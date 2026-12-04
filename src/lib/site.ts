const configuredBase = import.meta.env.BASE_URL;
const base = configuredBase === "/" ? "" : configuredBase.replace(/\/+$/, "");

export const site = {
  name: "boosted-ape",
  description:
    "Systems programming rabbit holes, compilers, and projects I start at 1am.",
  bio: "Systems programming rabbit holes, compilers, and projects I start at 1am.",
  url: "https://boosted-ape.github.io",
  github: "https://github.com/boosted-ape",
  locale: "en",
} as const;

/** Prefix a site-relative path with the configured base (`/cv`). */
export function path(p = ""): string {
  const clean = p.replace(/^\/+/, "");
  return clean ? `${base}/${clean}` : `${base}/`;
}
