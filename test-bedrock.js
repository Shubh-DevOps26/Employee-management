// test-bedrock.js
// Usage (project root, where .env is):  node test-bedrock.js
// Needs Node 18+ (built-in fetch). Reads AWS_BEARER_TOKEN_BEDROCK and AWS_BEDROCK_REGION from .env.
// It lists the text models + inference profiles visible to your key, sends a tiny "hi"
// (max 20 output tokens) to each, and prints which ones actually WORK for your account.
// Cost: a few paise at most, and only for the models that respond.

require('dotenv').config();

const clean = (v) => String(v || '').trim().replace(/^['"]|['"]$/g, '')
  .replace(/^set\s+AWS_BEARER_TOKEN_BEDROCK\s*=\s*/i, '');

const token = clean(process.env.AWS_BEARER_TOKEN_BEDROCK);
const region = clean(process.env.AWS_BEDROCK_REGION) || clean(process.env.AWS_REGION) || 'us-east-1';
const MAX_TESTS = 60;
const CONCURRENCY = 4;

if (!token) {
  console.error('AWS_BEARER_TOKEN_BEDROCK .env mein nahi mila.');
  process.exit(1);
}

const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', Accept: 'application/json' };

async function getJson(path) {
  const res = await fetch(`https://bedrock.${region}.amazonaws.com${path}`, { headers });
  const text = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${text.slice(0, 200)}`);
  return JSON.parse(text);
}

async function tryModel(id) {
  try {
    const res = await fetch(
      `https://bedrock-runtime.${region}.amazonaws.com/model/${encodeURIComponent(id)}/converse`,
      {
        method: 'POST',
        headers,
        body: JSON.stringify({
          messages: [{ role: 'user', content: [{ text: 'hi' }] }],
          inferenceConfig: { maxTokens: 20 }
        })
      }
    );
    if (res.ok) return { id, ok: true };
    const body = await res.text();
    let msg = body.slice(0, 120);
    try { msg = JSON.parse(body).message || msg; } catch (_) {}
    return { id, ok: false, status: res.status, msg };
  } catch (e) {
    return { id, ok: false, status: 0, msg: e.message };
  }
}

(async () => {
  console.log(`Region: ${region}\nModels list kar raha hu...\n`);
  const ids = new Set();

  try {
    const fm = await getJson('/foundation-models?byOutputModality=TEXT');
    for (const m of fm.modelSummaries || []) {
      const types = m.inferenceTypesSupported || [];
      if (types.includes('ON_DEMAND')) ids.add(m.modelId);
    }
  } catch (e) {
    console.log('Foundation models list nahi mili:', e.message);
  }

  try {
    const ip = await getJson('/inference-profiles?maxResults=1000');
    for (const p of ip.inferenceProfileSummaries || []) ids.add(p.inferenceProfileId);
  } catch (e) {
    console.log('Inference profiles list nahi mili:', e.message);
  }

  const list = [...ids].slice(0, MAX_TESTS);
  if (!list.length) {
    console.log('\nKoi model list nahi hui. Token/region check karo, ya console ke Workbench se manually test karo.');
    process.exit(1);
  }

  console.log(`${list.length} models test kar raha hu (thoda time lagega)...\n`);
  const results = [];
  for (let i = 0; i < list.length; i += CONCURRENCY) {
    const batch = await Promise.all(list.slice(i, i + CONCURRENCY).map(tryModel));
    for (const r of batch) {
      results.push(r);
      console.log((r.ok ? 'WORKS   ' : 'failed  ') + r.id + (r.ok ? '' : `  [${r.status}] ${r.msg.slice(0, 70)}`));
    }
  }

  const working = results.filter((r) => r.ok).map((r) => r.id);
  console.log('\n==================== RESULT ====================');
  if (working.length) {
    console.log('Ye models tumhare account pe CHAL RAHE hain:');
    working.forEach((id) => console.log('  ' + id));
    console.log('\n.env mein inme se koi ek daalo:\nAWS_BEDROCK_MODEL_ID=<upar wali ID>');
  } else {
    console.log('Koi bhi model respond nahi kiya. Account-level access nahi hai.');
    console.log('Next step: AWS Support > Account and billing case kholo, ya Groq ki free key use karo.');
  }
})();