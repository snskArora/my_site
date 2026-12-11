// Publishes the site's posts to dev.to (D81 to D83). Usage:
//   node scripts/devto-sync.mjs --posts <dist>/blogs/devto/posts.json [--seed devto-seed.json]
// Env: DEVTO_API_KEY (required), DEVTO_ENABLED=true to write; otherwise it only prints the plan.
import fs from 'node:fs';
import { payload, plan } from './devto-plan.mjs';

const API = 'https://dev.to/api';
const ATTEMPTS = 5;
const RETRY_MS = 40_000;
const GAP_MS = 3_000;

const arg = (name) => {
  const i = process.argv.indexOf(name);
  return i === -1 ? undefined : process.argv[i + 1];
};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const summary = [];
const out = (line = '') => {
  console.log(line);
  summary.push(line);
};

class Fatal extends Error {}

async function call(key, method, path, body) {
  for (let attempt = 1; ; attempt++) {
    let reason;
    try {
      const res = await fetch(`${API}${path}`, {
        method,
        headers: {
          'api-key': key,
          accept: 'application/vnd.forem.api-v1+json',
          'content-type': 'application/json',
          'user-agent': 'site-crosspost',
        },
        body: body ? JSON.stringify(body) : undefined,
      });
      if (res.ok) return res.status === 204 ? null : res.json();
      const text = (await res.text()).slice(0, 300);
      if (res.status !== 429 && res.status < 500) throw new Fatal(`${method} ${path}: HTTP ${res.status} ${text}`);
      reason = `HTTP ${res.status} ${text}`;
    } catch (error) {
      if (error instanceof Fatal) throw error;
      reason = error instanceof Error ? error.message : String(error);
    }
    if (attempt >= ATTEMPTS) throw new Error(`${method} ${path}: gave up after ${ATTEMPTS} attempts (${reason})`);
    console.log(`  ${method} ${path} failed (${reason}); retry ${attempt}/${ATTEMPTS - 1} in ${RETRY_MS / 1000}s`);
    await sleep(RETRY_MS);
  }
}

async function listArticles(key) {
  const all = [];
  for (let page = 1; ; page++) {
    const batch = await call(key, 'GET', `/articles/me/all?per_page=1000&page=${page}`);
    if (!Array.isArray(batch)) throw new Error('dev.to did not return a list of articles');
    all.push(...batch);
    if (batch.length < 1000) return all;
  }
}

function describe(action) {
  if (action.kind === 'create') return `create   "${action.post.title}"`;
  if (action.kind === 'update') return `update   "${action.post.title}" (${action.changed.join(', ')}) → article ${action.article.id}`;
  return `unpublish "${action.article.title}" (post ${action.postId} is gone) → article ${action.article.id}`;
}

async function run() {
  const key = process.env.DEVTO_API_KEY?.trim();
  const enabled = process.env.DEVTO_ENABLED === 'true';
  const postsFile = arg('--posts');
  const seedFile = arg('--seed');
  if (!postsFile) throw new Error('--posts <posts.json> is required');
  if (!key) {
    console.log('::notice::DEVTO_API_KEY is not set; skipping dev.to.');
    return 0;
  }
  const exported = JSON.parse(fs.readFileSync(postsFile, 'utf8'));
  if (exported.version !== 1 || !Array.isArray(exported.posts) || !exported.prefix) throw new Error(`${postsFile} is not a dev.to export`);
  if (!exported.posts.length) throw new Error(`${postsFile} has no posts; refusing to continue (it would unpublish everything)`);
  const seed = seedFile ? JSON.parse(fs.readFileSync(seedFile, 'utf8')) : {};

  const articles = await listArticles(key);
  const { actions, errors, untouched } = plan(exported.posts, articles, { prefix: exported.prefix, seed });

  out(`## dev.to ${enabled ? '' : '(preview: DEVTO_ENABLED is not true, nothing is changed)'}`);
  out();
  out(`${exported.posts.length} posts, ${articles.length} dev.to articles (${untouched} not linked to a post, left alone), ${actions.length} change(s).`);
  out();
  for (const action of actions) out(`- ${describe(action)}`);
  for (const error of errors) out(`- **error:** ${error}`);

  const failures = [];
  if (enabled) {
    for (const action of actions) {
      try {
        if (action.kind === 'create') await call(key, 'POST', '/articles', { article: payload(action.post) });
        else if (action.kind === 'update') await call(key, 'PUT', `/articles/${action.article.id}`, { article: payload(action.post) });
        else await call(key, 'PUT', `/articles/${action.article.id}`, { article: { published: false } });
        console.log(`  done: ${describe(action)}`);
      } catch (error) {
        failures.push(`${describe(action)}: ${error instanceof Error ? error.message : error}`);
      }
      await sleep(GAP_MS);
    }
    out();
    out(failures.length ? `${failures.length} change(s) failed:` : 'All changes applied.');
    for (const failure of failures) out(`- ${failure}`);
  }

  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${summary.join('\n')}\n`);
  for (const message of [...errors, ...failures]) console.log(`::error::${message}`);
  return errors.length || failures.length ? 1 : 0;
}

run().then(
  (code) => process.exit(code),
  (error) => {
    console.log(`::error::${error instanceof Error ? error.message : error}`);
    process.exit(1);
  },
);
