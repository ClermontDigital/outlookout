import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

/** A throwaway certificate for localhost, or null when openssl isn't installed. */
export function testCert(names = 'DNS:localhost,IP:127.0.0.1'): { key: string; cert: string } | null {
  const dir = mkdtempSync(path.join(tmpdir(), 'outlookout-cert-'));
  try {
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-subj', '/CN=localhost', '-addext', `subjectAltName=${names}`, '-keyout', path.join(dir, 'k'), '-out', path.join(dir, 'c')], { stdio: 'ignore' });
    return { key: readFileSync(path.join(dir, 'k'), 'utf8'), cert: readFileSync(path.join(dir, 'c'), 'utf8') };
  } catch { return null; }
  finally { rmSync(dir, { recursive: true, force: true }); }
}
