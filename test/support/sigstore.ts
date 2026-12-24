// A Sigstore of our own: its keys, and proofs made with them, as GitHub makes them for a workflow. So the real check runs on made-up releases.
import { createHash, generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import { initializeCA, initializeCTLog, initializeTLog, initializeTSA } from '@sigstore/mock';
import { REPOSITORY, REPOSITORY_ID } from '../../src/shared/brand.ts';

const TYPE = 'application/vnd.in-toto+json', GITHUB = 'https://token.actions.githubusercontent.com', pair = () => generateKeyPairSync('ec', { namedCurve: 'P-256' });
export const sha256 = (data: string | Uint8Array) => createHash('sha256').update(data).digest('hex');
/** Who makes a proof. What is left out is as in a real release. */
export interface Maker { repository?: string; repositoryId?: string; workflow?: string; ref?: string; issuer?: string; identity?: string; predicateType?: string; name?: string;
  /** The branch its certificate names, if that isn't the one the workflow came from. */ branch?: string;
  /** What is missing from it: its entry in the public log, that of its certificate, or anybody's word for when it was made. */ without?: 'log' | 'certificate log' | 'time' }

export async function sigstore() {
  const [ca, ct, tl] = [pair(), pair(), pair()], ctlog = await initializeCTLog(ct), authority = await initializeCA(ca, ctlog), quiet = await initializeCA(ca, undefined as never), clock = await initializeTSA(pair()), tlog = await initializeTLog('https://rekor.sigstore.dev', tl);
  Object.assign(clock, { getCurrentTime: () => new Date(Math.floor(Date.now() / 1000) * 1000) }); // whole seconds: one time in ten the reader stumbles over how it writes the thousandths
  const der = (k: KeyObject) => k.export({ type: 'spki', format: 'der' }), validFor = { start: '2020-01-01T00:00:00Z' }, chain = (...all: unknown[]) => ({ certificates: all.map(c => ({ rawBytes: Buffer.from(c as Uint8Array).toString('base64') })) });
  const log = (baseUrl: string, k: KeyObject) => ({ baseUrl, hashAlgorithm: 'SHA2_256', publicKey: { rawBytes: der(k).toString('base64'), keyDetails: 'PKIX_ECDSA_P256_SHA_256', validFor }, logId: { keyId: createHash('sha256').update(der(k)).digest('base64') } });
  const keys = {
    mediaType: 'application/vnd.dev.sigstore.trustedroot+json;version=0.1', timestampAuthorities: [{ subject: { organization: 'sigstore.mock', commonName: 'tsa' }, uri: 'https://timestamp.sigstore.dev', certChain: chain(clock.intCertificate, clock.rootCertificate), validFor }],
    tlogs: [log('https://rekor.sigstore.dev', tl.publicKey)], ctlogs: [log('https://ctfe.sigstore.dev', ct.publicKey)],
    certificateAuthorities: [{ subject: { organization: 'sigstore.mock', commonName: 'sigstore' }, uri: 'https://fulcio.sigstore.dev', certChain: chain(authority.rootCertificate), validFor }],
  };
  /** The proof that whoever `by` is made these bytes. */
  async function vouch(data: string, by: Maker = {}): Promise<object> {
    const repository = by.repository ?? REPOSITORY, ref = by.ref ?? 'refs/heads/main', workflow = by.workflow ?? '.github/workflows/build.yml', key = pair();
    const statement = { _type: 'https://in-toto.io/Statement/v1', subject: [{ name: by.name ?? 'update.json', digest: { sha256: sha256(data) } }], predicateType: by.predicateType ?? 'https://slsa.dev/provenance/v1', predicate: {} };
    const payload = Buffer.from(JSON.stringify(statement)), signature = sign('sha256', Buffer.concat([Buffer.from(`DSSEv1 ${TYPE.length} ${TYPE} ${payload.length} `), payload]), key.privateKey);
    const claim = (n: number, value: string, legacy = false) => ({ oid: `1.3.6.1.4.1.57264.1.${n}`, value, legacy }), issuer = by.issuer ?? GITHUB;
    const certificate = Buffer.from(await (by.without === 'certificate log' ? quiet : authority).issueCertificate({ publicKey: der(key.publicKey) as never, subjectAltName: by.identity ?? `https://github.com/${repository}/${workflow}@${ref}`, extensions: [claim(1, issuer, true), claim(8, issuer), claim(12, `https://github.com/${repository}`), claim(14, by.branch ?? ref), claim(15, by.repositoryId ?? REPOSITORY_ID)] }) as Uint8Array);
    const pem = `-----BEGIN CERTIFICATE-----\n${certificate.toString('base64').replace(/.{64}/g, '$&\n')}\n-----END CERTIFICATE-----\n`;
    const [entry] = Object.values(await tlog.log({ apiVersion: '0.0.1', kind: 'dsse', spec: { envelopeHash: { algorithm: 'sha256', value: '0'.repeat(64) }, payloadHash: { algorithm: 'sha256', value: sha256(payload) }, signatures: [{ signature: signature.toString('base64'), verifier: Buffer.from(pem).toString('base64') }] } })) as { body: string; integratedTime: number; logIndex: number; verification: { signedEntryTimestamp: string; inclusionProof: { logIndex: number; treeSize: number; rootHash: string; checkpoint: string } } }[];
    const e = entry!, p = e.verification.inclusionProof, stamp = () => clock.timestamp({ artifactHash: createHash('sha256').update(signature).digest(), hashAlgorithmOID: '2.16.840.1.101.3.4.2.1', nonce: 1, policyOID: '1.3.6.1.4.1.57264.2', certReq: false });
    // One in ten has a time such as 53.01 in it, as it should be written, and the library only reads 53 and 53.010. What GitHub gives has no such stamp.
    const time = async () => { for (;;) { const t = Buffer.from(await stamp() as Uint8Array); if (/\d{14}(\.\d{3})?Z/.test(t.toString('latin1'))) return t; } };
    return {
      mediaType: 'application/vnd.dev.sigstore.bundle.v0.3+json',
      verificationMaterial: {
        certificate: { rawBytes: certificate.toString('base64') },
        ...by.without === 'log' && { timestampVerificationData: { rfc3161Timestamps: [{ signedTimestamp: (await time()).toString('base64') }] } },
        tlogEntries: by.without === 'log' ? [] : [{ logIndex: String(e.logIndex), logId: { keyId: keys.tlogs[0]!.logId.keyId }, kindVersion: { kind: 'dsse', version: '0.0.1' }, integratedTime: String(e.integratedTime), ...by.without !== 'time' && { inclusionPromise: { signedEntryTimestamp: e.verification.signedEntryTimestamp } }, inclusionProof: { logIndex: String(p.logIndex), treeSize: String(p.treeSize), rootHash: Buffer.from(p.rootHash, 'hex').toString('base64'), hashes: [], checkpoint: { envelope: p.checkpoint } }, canonicalizedBody: e.body }],
      },
      dsseEnvelope: { payload: payload.toString('base64'), payloadType: TYPE, signatures: [{ sig: signature.toString('base64') }] },
    };
  }
  return { keys, vouch, /** The file a release has. */ offer: async (list: string, by?: Maker) => JSON.stringify({ list, proof: await vouch(list, by) }) };
}
