/**
 * Prepare PostgreSQL scripts for ER-diagram import.
 *
 * PostgreSQL migrations and pg_dump files contain many statements that do not
 * describe tables or relationships (extensions, routines, triggers, RLS,
 * policies, data inserts, session settings, etc.). Keep structural DDL and
 * skip the rest so one unrelated statement cannot abort the whole import.
 */
const COPY_TERMINATOR = String.fromCharCode(92) + ".";

export function stripPostgresDumpArtifacts(src) {
  if (typeof src !== "string" || src === "") return src;

  const kept = [];
  let dollarTag = null;
  let routineTag = null;
  let droppingRoutine = false;
  let inCopyData = false;
  let skipping = false;

  for (const line of src.split("\n")) {
    if (inCopyData) {
      if (line.trim() === COPY_TERMINATOR) inCopyData = false;
      continue;
    }

    if (skipping) {
      if (droppingRoutine) {
        if (routineTag) {
          if (line.includes(routineTag)) {
            routineTag = null;
            droppingRoutine = false;
            skipping = false;
          }
          continue;
        }

        const openedTag = findDollarQuoteOpen(line);
        if (openedTag) {
          routineTag = openedTag;
          continue;
        }
        if (endsStatement(line)) {
          droppingRoutine = false;
          skipping = false;
        }
        continue;
      }

      if (endsStatement(line)) skipping = false;
      continue;
    }

    if (dollarTag) {
      kept.push(line);
      if (line.includes(dollarTag)) dollarTag = null;
      continue;
    }

    if (/^\s*COPY\s.*\bFROM\s+stdin\s*;\s*$/i.test(line)) {
      inCopyData = true;
      continue;
    }

    if (isDroppedDumpStatement(line)) {
      droppingRoutine = /^\\s*CREATE\\s+(OR\\s+REPLACE\\s+)?(FUNCTION|PROCEDURE)\\b/i.test(
        line,
      );
      routineTag = droppingRoutine ? findDollarQuoteOpen(line) : null;
      skipping = droppingRoutine || !endsStatement(line);
      if (droppingRoutine && !routineTag && endsStatement(line)) {
        droppingRoutine = false;
        skipping = false;
      }
      continue;
    }

    const openedTag = findDollarQuoteOpen(line);
    if (openedTag) {
      kept.push(line);
      dollarTag = openedTag;
      continue;
    }

    kept.push(line);
  }

  return kept.join("\n");
}

function isDroppedDumpStatement(line) {
  return (
    /^\s*ALTER\s+TABLE\b.*\bADD\s+GENERATED\b/i.test(line) ||
    /^\s*CREATE\s+(OR\s+REPLACE\s+)?(FUNCTION|PROCEDURE)\b/i.test(line)
  );
}

function findDollarQuoteOpen(line) {
  const tags = line.match(/\$[A-Za-z_][A-Za-z0-9_]*\$|\$\$/g);
  if (!tags) return null;

  const counts = new Map();
  for (const tag of tags) counts.set(tag, (counts.get(tag) ?? 0) + 1);
  for (const [tag, count] of counts) {
    if (count % 2 === 1) return tag;
  }
  return null;
}

function endsStatement(line) {
  return /;\s*$/.test(line.trim());
}

/**
 * Split SQL only at semicolons outside strings, identifiers, comments and
 * dollar-quoted bodies. This is intentionally a lexer, not split(";").
 */
export function splitPostgresStatements(sql) {
  const statements = [];
  let statement = "";
  let singleQuote = false;
  let doubleQuote = false;
  let lineComment = false;
  let blockDepth = 0;
  let dollarTag = null;

  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i];
    const next = sql[i + 1];

    if (lineComment) {
      statement += ch;
      if (ch === "\n") lineComment = false;
      continue;
    }

    if (blockDepth > 0) {
      statement += ch;
      if (ch === "/" && next === "*") {
        statement += next;
        i++;
        blockDepth++;
      } else if (ch === "*" && next === "/") {
        statement += next;
        i++;
        blockDepth--;
      }
      continue;
    }

    if (dollarTag) {
      if (sql.startsWith(dollarTag, i)) {
        statement += dollarTag;
        i += dollarTag.length - 1;
        dollarTag = null;
      } else {
        statement += ch;
      }
      continue;
    }

    if (singleQuote) {
      statement += ch;
      if (ch === "\\" && i + 1 < sql.length) {
        statement += sql[++i];
      } else if (ch === "'" && next === "'") {
        statement += next;
        i++;
      } else if (ch === "'") {
        singleQuote = false;
      }
      continue;
    }

    if (doubleQuote) {
      statement += ch;
      if (ch === '"' && next === '"') {
        statement += next;
        i++;
      } else if (ch === '"') {
        doubleQuote = false;
      }
      continue;
    }

    if (ch === "-" && next === "-") {
      statement += ch + next;
      i++;
      lineComment = true;
      continue;
    }
    if (ch === "/" && next === "*") {
      statement += ch + next;
      i++;
      blockDepth = 1;
      continue;
    }
    if (ch === "'") {
      statement += ch;
      singleQuote = true;
      continue;
    }
    if (ch === '"') {
      statement += ch;
      doubleQuote = true;
      continue;
    }
    if (ch === "$") {
      const match = sql.slice(i).match(/^\$[A-Za-z_][A-Za-z0-9_]*\$|^\$\$/);
      if (match) {
        dollarTag = match[0];
        statement += dollarTag;
        i += dollarTag.length - 1;
        continue;
      }
    }

    if (ch === ";") {
      statement += ch;
      if (statement.trim()) statements.push(statement.trim());
      statement = "";
      continue;
    }

    statement += ch;
  }

  if (statement.trim()) statements.push(statement.trim());
  return statements;
}

function stripLeadingComments(statement) {
  let text = statement.trimStart();
  while (text.startsWith("--") || text.startsWith("/*")) {
    if (text.startsWith("--")) {
      const newline = text.indexOf("\n");
      if (newline < 0) return "";
      text = text.slice(newline + 1).trimStart();
    } else {
      let depth = 1;
      let i = 2;
      while (i < text.length && depth) {
        if (text.startsWith("/*", i)) {
          depth++;
          i += 2;
        } else if (text.startsWith("*/", i)) {
          depth--;
          i += 2;
        } else {
          i++;
        }
      }
      text = text.slice(i).trimStart();
    }
  }
  return text;
}

function isDiagramStatement(statement) {
  const sql = stripLeadingComments(statement);
  return (
    /^CREATE\s+(?:UNLOGGED\s+|TEMP(?:ORARY)?\s+)?TABLE\b/i.test(sql) ||
    /^CREATE\s+(?:UNIQUE\s+)?INDEX\b/i.test(sql) ||
    /^CREATE\s+TYPE\b/i.test(sql) ||
    /^COMMENT\s+ON\s+(?:TABLE|COLUMN)\b/i.test(sql) ||
    (/^ALTER\s+TABLE\b/i.test(sql) &&
      /\b(?:ADD\s+(?:CONSTRAINT|COLUMN|PRIMARY\s+KEY|FOREIGN\s+KEY|UNIQUE|CHECK)|DROP\s+(?:CONSTRAINT|COLUMN)|ALTER\s+COLUMN)\b/i.test(
        sql,
      ))
  );
}

/**
 * Return only statements drawDB can represent. The caller parses these
 * individually, so unsupported migration statements are skipped while a
 * malformed table/constraint still reports a useful parser error.
 */
export function preparePostgresImport(src) {
  const cleaned = stripPostgresDumpArtifacts(src);
  const statements = splitPostgresStatements(cleaned);
  const structural = statements.filter(isDiagramStatement);
  return {
    sql: structural.join("\n"),
    skipped:
      statements.length - structural.length + (cleaned !== src ? 1 : 0),
    total: statements.length,
  };
}
