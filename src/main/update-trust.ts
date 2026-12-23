import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { bundleFromJSON } from '@sigstore/bundle';
import { TrustedRoot } from '@sigstore/protobuf-specs';
import seeds from '@sigstore/tuf/seeds.json' with { type: 'json' };
import { toSignedEntity, toTrustMaterial, Verifier } from '@sigstore/verify';
import { BaseFetcher, Updater } from 'tuf-js';
import { DownloadHTTPError } from 'tuf-js/dist/error.js';
import { REPOSITORY, REPOSITORY_ID } from '../shared/brand.ts';

// An update can do whatever the person can, so it has to prove where it comes from. The Build workflow lists the files of a release with
// their hashes, and GitHub vouches for that list through Sigstore: these bytes were made by this workflow, in this repository, on its main
// branch. Whoever can only change the files of a release, or what travels between GitHub and here, can't make such a proof. There is no key
// of our own that could leak or get lost.

export interface Release { version: string; files: Record<string, { size: number; sha256: string }> }
/** The name the list had when GitHub vouched for it. Nothing else the workflow ever vouched for can pass for it. */
export const LIST = 'update.json';
/** Everything in here is part of how installed copies recognise a release: docs/RELEASING.md says what that means for changes to it. */
const ISSUER = 'https://token.actions.githubusercontent.com', BRANCH = 'refs/heads/main', WORKFLOW = `https://github.com/${REPOSITORY}/.github/workflows/build.yml@${BRANCH}`;
const claim = (n: number, value: string) => ({ oid: { id: [1, 3, 6, 1, 4, 1, 57264, 1, n] }, value: Buffer.from(value) });
/** The issuer, the branch, and the repository's number: a name could be given to somebody else one day. */
const CLAIMS = [claim(8, ISSUER), claim(14, BRANCH), claim(15, REPOSITORY_ID)];

const seed = seeds['https://tuf-repo-cdn.sigstore.dev'], decoded = (base64: string) => Buffer.from(base64, 'base64');
/** Sigstore's own keys, as they were when this version was built. */
export const KEYS: unknown = JSON.parse(decoded(seed.targets['trusted_root.json']).toString());
/** Where today's can be had, and what they are recognised by. This is Sigstore's own repository, on GitHub like everything else that is asked. */
export const NEWER_KEYS = { url: 'https://sigstore.github.io/root-signing', first: decoded(seed['root.json']) };

/** What the release says about itself. Throws if anything at all about the proof isn't right. */
export function readRelease(text: string, keys: unknown): Release {
  const { list, proof } = JSON.parse(text) as { list: unknown; proof: unknown };
  if (typeof list !== 'string') throw new Error('no list');
  const bundle = bundleFromJSON(proof);
  if (bundle.content.$case !== 'dsseEnvelope' || bundle.content.dsseEnvelope.payloadType !== 'application/vnd.in-toto+json') throw new Error('not a statement');
  const signer = new Verifier(toTrustMaterial(TrustedRoot.fromJSON(keys)), { ctlogThreshold: 1, tlogThreshold: 1, timestampThreshold: 1 }).verify(toSignedEntity(bundle), { extensions: { issuer: ISSUER }, oids: CLAIMS });
  // Compared here, because the library takes a name as a pattern, and in a pattern a dot stands for anything.
  if (signer.identity?.subjectAlternativeName !== WORKFLOW) throw new Error(`made by ${signer.identity?.subjectAlternativeName}`);
  const statement = JSON.parse(bundle.content.dsseEnvelope.payload.toString()) as { _type?: string; predicateType?: string; subject?: { name?: string; digest?: { sha256?: string } }[] };
  if (statement._type !== 'https://in-toto.io/Statement/v1' || statement.predicateType !== 'https://slsa.dev/provenance/v1') throw new Error('another kind of statement');
  const sha256 = createHash('sha256').update(list).digest('hex');
  if (!statement.subject?.some(s => s.name === LIST && s.digest?.sha256 === sha256)) throw new Error('the list is not the one that was vouched for');

  const r = JSON.parse(list) as Release;
  if (!/^\d{1,5}\.\d{1,5}\.\d{1,5}$/.test(r.version) || typeof r.files !== 'object' || !r.files) throw new Error('not a list of files');
  for (const f of Object.values(r.files)) if (!Number.isSafeInteger(f?.size) || f.size <= 0 || !/^[0-9a-f]{64}$/.test(f.sha256)) throw new Error('not a list of files');
  return r;
}

/**
 * Without single entries this version can't read, as one of a new kind doesn't make the others any worse. If that leaves nothing to go by, it
 * throws, and those built in have to do.
 */
function usable(all: Record<string, unknown>): unknown {
  const some = (name: string, least: number) => {
    const good = [all[name] ?? []].flat().filter(one => { try { toTrustMaterial(TrustedRoot.fromJSON({ [name]: [one] })); return true; } catch { return false; } });
    if (good.length < least) throw new Error(`none of its ${name} can be read`); return { [name]: good };
  };
  return { ...all, ...some('tlogs', 1), ...some('ctlogs', 1), ...some('certificateAuthorities', 1), ...some('timestampAuthorities', 0) };
}

/**
 * Sigstore changes its keys now and then, and takes back any that leaked. Each set of its root keys vouches for the next, so a copy of
 * Outlookout that hasn't been used for years still finds its way to today's. Nothing of this is kept: it starts from what was built in.
 */
export async function newerKeys(from: { url: string; first: Buffer }, get: (url: string) => Promise<{ status: number; body: AsyncIterable<Uint8Array> }>): Promise<unknown> {
  class Fetcher extends BaseFetcher { async fetch(url: string) { const r = await get(url); if (r.status !== 200) throw new DownloadHTTPError(url, r.status); return Readable.toWeb(Readable.from(r.body)) as never; } }
  const dir = await mkdtemp(path.join(os.tmpdir(), 'outlookout-keys-'));
  try {
    await writeFile(path.join(dir, 'root.json'), from.first);
    const tuf = new Updater({ metadataBaseUrl: from.url, targetBaseUrl: `${from.url}/targets`, metadataDir: dir, targetDir: dir, fetcher: new Fetcher() });
    const target = await tuf.getTargetInfo('trusted_root.json'); if (!target) throw new Error('no keys there');
    return usable(JSON.parse(await readFile(await tuf.downloadTarget(target), 'utf8')));
  } finally { await rm(dir, { recursive: true, force: true }).catch(() => {}); }
}
