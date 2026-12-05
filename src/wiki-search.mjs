import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { performance } from "node:perf_hooks";
import { sections } from "./markdown-structure.mjs";
import { references } from "./wiki.mjs";

const SCHEMA = "markdown-sections-v5";
export class WikiSearch {
  #results = new Map();
  #resultBytes = 0;
  #resultCommit;

  constructor(filename) {
    if (filename !== ":memory:")
      fs.mkdirSync(path.dirname(filename), { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(filename);
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA busy_timeout=3000;
      CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY, value TEXT);
      CREATE TABLE IF NOT EXISTS pages(id TEXT PRIMARY KEY, blob TEXT, title TEXT, description TEXT, topic TEXT, updated_at TEXT NOT NULL DEFAULT '');
      CREATE TABLE IF NOT EXISTS links(source TEXT, target TEXT, PRIMARY KEY(source,target));
      CREATE INDEX IF NOT EXISTS incoming ON links(target);
      CREATE TABLE IF NOT EXISTS passage_map(article TEXT, passage INTEGER PRIMARY KEY);
      CREATE INDEX IF NOT EXISTS article_passages ON passage_map(article);
      CREATE VIRTUAL TABLE IF NOT EXISTS passages USING fts5(article UNINDEXED, anchor UNINDEXED, states UNINDEXED, title, aliases, heading, body, tokenize='porter unicode61', prefix='2 3 4');
      CREATE VIRTUAL TABLE IF NOT EXISTS articles_fts USING fts5(article UNINDEXED, title, aliases, description, body, tokenize='porter unicode61', prefix='2 3 4');`);
    if (
      this.db.prepare("SELECT value FROM meta WHERE key='schema'").get()
        ?.value !== SCHEMA
    ) {
      this.db.exec(`
        DROP TABLE IF EXISTS passages;
        DROP TABLE IF EXISTS articles_fts;
        DROP TABLE IF EXISTS pages;
        DROP TABLE IF EXISTS passage_map;
        DROP TABLE IF EXISTS links;
        DELETE FROM meta;
        CREATE TABLE pages(id TEXT PRIMARY KEY, blob TEXT, title TEXT, description TEXT, topic TEXT, updated_at TEXT NOT NULL DEFAULT '');
        CREATE TABLE links(source TEXT, target TEXT, PRIMARY KEY(source,target));
        CREATE INDEX incoming ON links(target);
        CREATE TABLE passage_map(article TEXT, passage INTEGER PRIMARY KEY);
        CREATE INDEX article_passages ON passage_map(article);
        CREATE VIRTUAL TABLE passages USING fts5(article UNINDEXED, anchor UNINDEXED, states UNINDEXED, title, aliases, heading, body, tokenize='porter unicode61', prefix='2 3 4');
        CREATE VIRTUAL TABLE articles_fts USING fts5(article UNINDEXED, title, aliases, description, body, tokenize='porter unicode61', prefix='2 3 4');
      `);
      this.db.prepare("INSERT INTO meta VALUES('schema',?)").run(SCHEMA);
    }
    this.snippets = this.db.prepare(
      "SELECT snippet(passages,6,'','',' … ',30) AS snippet FROM passages WHERE passages MATCH ? AND rowid=?",
    );
    this.articleSnippets = this.db.prepare(
      "SELECT snippet(articles_fts,4,'','',' … ',30) AS snippet FROM articles_fts WHERE articles_fts MATCH ? AND rowid=?",
    );
    this.revision = this.db.prepare(
      "SELECT value FROM meta WHERE key='commit'",
    );
  }
  // Keep serving queries on the same WAL snapshot as the adopted article tree.
  // The refresh connection may publish a newer index in parallel; it becomes
  // visible here only when the main thread adopts its matching Git snapshot.
  pin(commit) {
    if (this.pinned) this.db.exec("COMMIT");
    this.pinned = false;
    this.db.exec("BEGIN");
    try {
      const indexed = this.db
        .prepare("SELECT value FROM meta WHERE key='commit'")
        .get()?.value;
      if (indexed !== commit)
        throw Error("Article index revision does not match its snapshot");
      this.pinned = true;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }
  sync(wiki) {
    const started = performance.now();
    if (
      this.db.prepare("SELECT value FROM meta WHERE key='commit'").get()
        ?.value === wiki.head
    )
      return { changed: 0, deleted: 0, milliseconds: 0 };
    const prior = new Map(
      this.db
        .prepare("SELECT id,blob FROM pages")
        .all()
        .map((p) => [p.id, p.blob]),
    );
    let changed = 0,
      deleted = 0;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const remove = (id) => {
        this.db
          .prepare(
            "DELETE FROM passages WHERE rowid IN (SELECT passage FROM passage_map WHERE article=?)",
          )
          .run(id);
        this.db.prepare("DELETE FROM articles_fts WHERE article=?").run(id);
        this.db.prepare("DELETE FROM passage_map WHERE article=?").run(id);
        this.db.prepare("DELETE FROM links WHERE source=?").run(id);
        this.db.prepare("DELETE FROM pages WHERE id=?").run(id);
      };
      for (const id of prior.keys())
        if (!wiki.pages.has(id)) {
          remove(id);
          deleted++;
        }
      for (const p of wiki.pages.values()) {
        if (prior.get(p.id) === p.blob) continue;
        if (prior.has(p.id)) remove(p.id);
        const updatedAt =
          wiki.fileInfo?.get(p.id)?.created_at || p.updated || "";
        this.db
          .prepare("INSERT INTO pages VALUES(?,?,?,?,?,?)")
          .run(p.id, p.blob, p.title, p.description, p.topic, updatedAt);
        const extracted = sections(p.body);
        extracted[0].body = p.description + "\n" + extracted[0].body;
        const fullText = extracted
          .map((s) => (s.anchor ? `${s.heading}\n${s.body}` : s.body))
          .join("\n");
        this.db
          .prepare("INSERT INTO articles_fts VALUES(?,?,?,?,?)")
          .run(
            p.id,
            p.title,
            (p.aliases || []).join(" "),
            p.description,
            fullText,
          );
        for (const s of extracted) {
          const inserted = this.db
            .prepare("INSERT INTO passages VALUES(?,?,?,?,?,?,?)")
            .run(
              p.id,
              s.anchor,
              s.states.join(" "),
              p.title,
              (p.aliases || []).join(" "),
              s.heading,
              s.body,
            );
          this.db
            .prepare("INSERT INTO passage_map VALUES(?,?)")
            .run(p.id, inserted.lastInsertRowid);
        }
        for (const target of new Set([
          ...(wiki.linkCache?.get(p.blob) || references(p.body)),
          ...p.related,
        ]))
          this.db.prepare("INSERT INTO links VALUES(?,?)").run(p.id, target);
        changed++;
      }
      this.db
        .prepare("INSERT OR REPLACE INTO meta VALUES('commit',?)")
        .run(wiki.head);
      this.db.exec("COMMIT");
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
    return { changed, deleted, milliseconds: performance.now() - started };
  }
  backlinks(id) {
    return this.db
      .prepare(
        "SELECT p.id,p.title FROM links l JOIN pages p ON p.id=l.source WHERE target=? ORDER BY p.title",
      )
      .all(id);
  }
  search(query, options = {}) {
    // Hosted readers already pin their adopted index. Standalone readers also
    // need one snapshot across candidate selection and snippet extraction.
    if (this.db.isTransaction) return this.#search(query, options);
    this.db.exec("BEGIN");
    try {
      return this.#search(query, options);
    } finally {
      this.db.exec("ROLLBACK");
    }
  }
  #search(
    query,
    {
      topic = "",
      state = "",
      sort = "",
      updated_before = "",
      updated_after = "",
      limit = 20,
      offset = 0,
    } = {},
  ) {
    const start = performance.now();
    const validDateFilter = (value) =>
      !value ||
      (typeof value === "string" &&
        /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2}))?$/.test(
          value,
        ));
    if (
      typeof query !== "string" ||
      query.length > 300 ||
      !Number.isInteger(limit) ||
      limit < 1 ||
      limit > 40 ||
      !Number.isInteger(offset) ||
      offset < 0 ||
      offset > 10000 ||
      !["", "wip", "pending", "done"].includes(state) ||
      !["", "relevance", "updated"].includes(sort) ||
      !validDateFilter(updated_before) ||
      !validDateFilter(updated_after)
    )
      throw Error("Invalid search");
    // Treat user text as literal terms, never SQL or raw FTS operators. Prefix
    // matching supports incremental typing. Exact phrases use double quotes.
    const rawTerms = query.match(/"[^"]+"|[\p{L}\p{N}_-]+/gu) || [];
    const terms = rawTerms.filter((t) => /[\p{L}\p{N}]/u.test(t));
    if (terms.length > 30) throw Error("Too many search terms");
    const exprs = terms.map((t) =>
      t.startsWith('"') ? `"${t.slice(1, -1).replaceAll('"', "")}"` : `"${t}"*`,
    );
    const andMatch = exprs.join(" AND ");
    const orMatch = exprs.length > 1 ? exprs.join(" OR ") : "";
    // The commit is read inside this query's pinned snapshot, including for
    // standalone readers. Never reuse results from a newer or older index.
    const commit = this.revision.get()?.value;
    if (commit !== this.#resultCommit) {
      this.#results.clear();
      this.#resultBytes = 0;
      this.#resultCommit = commit;
    }
    const key =
      commit && typeof topic === "string"
        ? JSON.stringify([
            query,
            topic,
            state,
            sort,
            updated_before,
            updated_after,
            limit,
            offset,
          ])
        : null;
    const cached = key && this.#results.get(key);
    const copy = (result) => ({
      ...result,
      articles: result.articles.map((article) => ({ ...article })),
      milliseconds: performance.now() - start,
    });
    if (cached) {
      this.#results.delete(key);
      this.#results.set(key, cached);
      return copy(cached.result);
    }
    const queryCandidates = (match) => {
      const passageRows = this.db
        .prepare(
          `SELECT article AS id, anchor, heading, passages.rowid AS passage,
          rank AS score, p.title, p.description, p.topic, p.updated_at
        FROM passages JOIN pages p ON p.id=passages.article
        WHERE passages MATCH ? AND rank MATCH 'bm25(0,0,0,12,10,5,1)'
          AND (?='' OR p.topic=?)
          AND (?='' OR instr(passages.states,?)>0)
          AND (?='' OR p.updated_at < ?)
          AND (?='' OR p.updated_at >= ?)
        ORDER BY rank LIMIT 800`,
        )
        .all(
          match,
          topic,
          topic,
          state,
          state,
          updated_before,
          updated_before,
          updated_after,
          updated_after,
        );
      const unique = new Map();
      for (const row of passageRows)
        if (!unique.has(row.id))
          unique.set(row.id, { ...row, source: "passage", match });
      // Also query whole-article FTS so queries spanning multiple sections match.
      const articleRows = this.db
        .prepare(
          `SELECT article AS id, '' AS anchor, 'Overview' AS heading,
          articles_fts.rowid AS article_rowid,
          rank AS score, p.title, p.description, p.topic, p.updated_at
        FROM articles_fts JOIN pages p ON p.id=articles_fts.article
        WHERE articles_fts MATCH ? AND rank MATCH 'bm25(0,12,10,4,1)'
          AND (?='' OR p.topic=?)
          AND (?='' OR EXISTS(SELECT 1 FROM passages WHERE article=p.id AND instr(states,?)>0))
          AND (?='' OR p.updated_at < ?)
          AND (?='' OR p.updated_at >= ?)
        ORDER BY rank LIMIT 400`,
        )
        .all(
          match,
          topic,
          topic,
          state,
          state,
          updated_before,
          updated_before,
          updated_after,
          updated_after,
        );
      for (const row of articleRows) {
        if (!unique.has(row.id))
          unique.set(row.id, { ...row, source: "article", match });
      }
      return [...unique.values()];
    };
    let all;
    let relaxed = false;
    let truncated = false;
    if (andMatch) {
      all = queryCandidates(andMatch);
      if (!all.length && orMatch) {
        all = queryCandidates(orMatch);
        relaxed = all.length > 0;
      }
      truncated = all.length >= 400;
      const title = query.trim().toLowerCase();
      all.sort((a, b) => {
        if (sort === "updated")
          return (
            String(b.updated_at || "").localeCompare(
              String(a.updated_at || ""),
            ) || Number(a.score) - Number(b.score)
          );
        return (
          Number(String(b.title).toLowerCase() === title) -
            Number(String(a.title).toLowerCase() === title) ||
          Number(a.score) - Number(b.score)
        );
      });
    } else {
      const orderBy =
        sort === "updated" ? "p.updated_at DESC, p.title ASC" : "p.title ASC";
      const rows = this.db
        .prepare(
          `SELECT p.id,'' AS anchor,'Overview' AS heading,p.description AS snippet,p.title,p.description,p.topic,p.updated_at,0 AS score
        FROM pages p
        WHERE (?='' OR p.topic=?)
          AND (?='' OR EXISTS(SELECT 1 FROM passages WHERE article=p.id AND instr(states,?)>0))
          AND (?='' OR p.updated_at < ?)
          AND (?='' OR p.updated_at >= ?)
        ORDER BY ${orderBy} LIMIT 400`,
        )
        .all(
          topic,
          topic,
          state,
          state,
          updated_before,
          updated_before,
          updated_after,
          updated_after,
        );
      all = rows;
      truncated = rows.length === 400;
    }
    // Keep the same ranked candidates and winning passage for each article.
    // Extract snippets only for the requested page, on this same WAL snapshot.
    const articles = all
      .slice(offset, offset + limit)
      .map(({ passage, article_rowid, source, match, ...row }) => ({
        ...row,
        // Bind the FTS rowid as INTEGER; JavaScript numbers bind as REAL.
        ...(source === "passage"
          ? {
              snippet:
                this.snippets.get(match, BigInt(passage))?.snippet ||
                row.description,
            }
          : source === "article"
            ? {
                snippet:
                  this.articleSnippets.get(match, BigInt(article_rowid))
                    ?.snippet || row.description,
              }
            : {}),
        url: `/wiki/${row.id}/${row.anchor ? "#" + row.anchor : ""}`,
      }));
    const result = {
      total: all.length,
      truncated,
      ...(relaxed ? { relaxed: true } : {}),
      nextOffset: offset + limit < all.length ? offset + limit : null,
      articles,
    };
    if (key) {
      const bytes = Buffer.byteLength(JSON.stringify(result));
      // Bound retained result data, not accepted queries or result sizes.
      if (bytes <= 4 * 1024 * 1024) {
        while (
          this.#results.size >= 64 ||
          this.#resultBytes + bytes > 4 * 1024 * 1024
        ) {
          const oldest = this.#results.keys().next().value;
          this.#resultBytes -= this.#results.get(oldest).bytes;
          this.#results.delete(oldest);
        }
        this.#results.set(key, { result, bytes });
        this.#resultBytes += bytes;
      }
    }
    return copy(result);
  }
  close() {
    this.db.close();
    this.#results.clear();
    this.#resultBytes = 0;
  }
}
