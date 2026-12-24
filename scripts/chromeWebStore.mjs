import { readFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';

const API = 'https://chromewebstore.googleapis.com';
const PACKAGE = 'release/stream-adblocker-chrome-mv3.zip';
const UPLOAD_TIMEOUT_MS = 5 * 60_000;

function env(name) {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
}

const token = env('CWS_ACCESS_TOKEN');
const item = `v2/publishers/${env('CWS_PUBLISHER_ID')}/items/${env('CWS_EXTENSION_ID')}`;

async function request(path, init = {}) {
  const response = await fetch(`${API}/${path}`, {
    ...init,
    headers: { ...init.headers, Authorization: `Bearer ${token}` },
  });
  const body = await response.text();
  if (!response.ok) throw new Error(`Chrome Web Store answered ${response.status}: ${body}`);
  return JSON.parse(body);
}

const fetchStatus = () => request(`${item}:fetchStatus`);

function describeRevision(revision) {
  if (!revision) return 'none';
  const versions = revision.distributionChannels?.map((channel) => channel.crxVersion) ?? [];
  return `${versions.join(', ') || 'unknown version'} (${revision.state})`;
}

async function printStatus() {
  const status = await fetchStatus();
  console.log(`Published: ${describeRevision(status.publishedItemRevisionStatus)}`);
  console.log(`Submitted: ${describeRevision(status.submittedItemRevisionStatus)}`);
}

async function upload() {
  const result = await request(`upload/${item}:upload`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/zip' },
    body: await readFile(PACKAGE),
  });
  let state = result.uploadState;
  const deadline = Date.now() + UPLOAD_TIMEOUT_MS;
  while (state === 'IN_PROGRESS' && Date.now() < deadline) {
    await delay(5_000);
    state = (await fetchStatus()).lastAsyncUploadState;
  }
  if (state !== 'SUCCEEDED') throw new Error(`The upload ended as ${state}`);
  console.log('Uploaded the package.');
}

async function submit() {
  const result = await request(`${item}:publish`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ publishType: 'DEFAULT_PUBLISH' }),
  });
  for (const warning of result.warningInfo?.warnings ?? []) {
    console.log(`Warning: ${warning.description}`);
  }
  console.log(`Submitted for review: ${result.state}`);
}

const command = process.argv[2];
if (command === 'status') {
  await printStatus();
} else if (command === 'publish') {
  await upload();
  await submit();
} else {
  throw new Error('Use "status" or "publish"');
}
