import rss from "@astrojs/rss";
import type { APIContext } from "astro";
import { getPosts, postHref } from "../lib/posts";
import { path, site } from "../lib/site";

export async function GET(context: APIContext) {
  const posts = await getPosts();
  const origin = context.site ?? site.url;

  return rss({
    title: site.name,
    description: site.description,
    site: new URL(path(), origin),
    items: posts.map((post) => ({
      title: post.data.title,
      pubDate: post.data.date,
      description: post.data.summary,
      link: postHref(post),
      categories: post.data.tags,
    })),
    customData: "<language>en</language>",
  });
}
