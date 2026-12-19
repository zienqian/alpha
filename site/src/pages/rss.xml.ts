import rss from '@astrojs/rss';
import type { APIContext } from 'astro';
import { SITE } from '../config';
import { getPublishedPosts } from '../utils/posts';
import { withBase } from '../utils/url';

export async function GET(context: APIContext) {
  const posts = await getPublishedPosts();

  const siteRoot = new URL(withBase('/'), context.site ?? 'https://zienqian.github.io');

  return rss({
    title: SITE.title,
    description: SITE.description,
    site: siteRoot,
    items: posts.map((post) => ({
      title: post.data.title,
      description: post.data.description,
      pubDate: post.data.pubDate,
      author: post.data.author ?? SITE.author,
      link: withBase(`/posts/${post.id}/`),
      categories: Array.from(new Set([post.data.category, ...post.data.tags])),
    })),
    customData: `<language>${SITE.lang}</language>`,
  });
}
