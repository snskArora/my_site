// Decides what to create, update or unpublish on dev.to. No network access: devto-sync.mjs feeds it data.

const norm = (text) => String(text ?? '').replace(/\r\n/g, '\n').trim();

export function articleTags(article) {
  if (Array.isArray(article.tag_list)) return article.tag_list;
  return String(article.tag_list ?? article.tags ?? '')
    .split(',')
    .map((tag) => tag.trim())
    .filter(Boolean);
}

// The post id an article belongs to: from its canonical URL on the site, or from the one-time seed map.
export function postIdOf(article, prefix, seedByArticle) {
  const canonical = String(article.canonical_url ?? '');
  if (canonical.startsWith(prefix)) {
    const rest = canonical.slice(prefix.length);
    const match = /^[^/?#]+-([0-9a-f]{6,})$/.exec(rest);
    if (match) return match[1];
  }
  return seedByArticle.get(Number(article.id));
}

export function differences(article, post) {
  const changed = [];
  if (!article.published) changed.push('published');
  if (article.title !== post.title) changed.push('title');
  if (norm(article.body_markdown) !== norm(post.body)) changed.push('body');
  const have = [...articleTags(article)].sort().join(',');
  const want = [...post.tags].sort().join(',');
  if (have !== want) changed.push('tags');
  if (String(article.canonical_url ?? '') !== post.url) changed.push('canonical');
  if (!article.cover_image) changed.push('cover');
  return changed;
}

export function payload(post, published = true) {
  return {
    title: post.title,
    body_markdown: post.body,
    published,
    series: post.series,
    main_image: post.cover,
    canonical_url: post.url,
    description: post.description,
    tags: post.tags.join(', '),
  };
}

export function plan(posts, articles, { prefix, seed = {}, maxUnpublish = 2 }) {
  const seedByArticle = new Map(Object.entries(seed).map(([postId, articleId]) => [Number(articleId), postId]));
  const byPost = new Map();
  const errors = [];
  let untouched = 0;
  for (const article of articles) {
    const postId = postIdOf(article, prefix, seedByArticle);
    if (!postId) {
      untouched++;
      continue;
    }
    if (byPost.has(postId)) {
      errors.push(`Post ${postId} matches two dev.to articles (${byPost.get(postId).id} and ${article.id}); fix one by hand.`);
      continue;
    }
    byPost.set(postId, article);
  }

  const creates = [];
  const updates = [];
  for (const post of posts) {
    const article = byPost.get(post.id);
    if (!article) {
      creates.push({ kind: 'create', post });
      continue;
    }
    const changed = differences(article, post);
    if (changed.length) updates.push({ kind: 'update', post, article, changed });
  }

  const ids = new Set(posts.map((post) => post.id));
  let unpublishes = [...byPost]
    .filter(([postId, article]) => !ids.has(postId) && article.published)
    .map(([postId, article]) => ({ kind: 'unpublish', postId, article }));

  const clashes = new Set();
  for (const create of creates) {
    const twin = unpublishes.find((u) => u.article.title === create.post.title);
    if (twin) {
      errors.push(
        `"${create.post.title}" looks like a re-created post (new id ${create.post.id}, old article ${twin.article.id}); neither is changed. Link them by hand (add "${create.post.id}": ${twin.article.id} to devto-seed.json) or rename one.`,
      );
      clashes.add(create);
      clashes.add(twin);
    }
  }
  const finalCreates = creates.filter((c) => !clashes.has(c));
  unpublishes = unpublishes.filter((u) => !clashes.has(u));
  if (unpublishes.length > maxUnpublish) {
    errors.push(
      `${unpublishes.length} posts would be unpublished, more than the limit of ${maxUnpublish}; none were. Check that the content is complete: ${unpublishes.map((u) => `"${u.article.title}"`).join(', ')}.`,
    );
    unpublishes = [];
  }

  return { actions: [...finalCreates, ...updates, ...unpublishes], errors, untouched };
}
