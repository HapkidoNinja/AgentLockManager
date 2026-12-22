/** Vite's `import.meta.glob`, as routes.test.ts uses it: every matching file's text, by path. */
interface ImportMeta {
  glob(patterns: string[], options: { query: "?raw"; import: "default"; eager: true }): Record<string, string>;
}
