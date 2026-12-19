// Single source of truth for the Papilot external-agent CLI command surface,
// JSON schemas, PAPER_TOOLS mapping, and concise SKILL.md workflow guide.

export const LAUNCHER_COMMANDS = new Set(['doctor', 'demo', 'connect', 'codex', 'service']);

export const CLIENT_NOUNS = new Set([
  'status',
  'paper',
  'build',
  'pdf',
  'notes',
  'library',
  'citations',
  'diff',
  'memory',
  'schema',
  'skill',
]);

export const CLIENT_COMMANDS = [
  {
    noun: 'status',
    verb: null,
    method: 'status',
    readOnly: true,
    paperScoped: false,
    summary: 'Show running Papilot instance, resolved paper/document, build state, open note count, and UI URL (no side effects).',
    flags: {
      all: { type: 'boolean', description: 'List all live local Papilot instances.' },
    },
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        all: { type: 'boolean' },
      },
    },
  },
  {
    noun: 'paper',
    verb: 'list',
    method: 'paper.list',
    readOnly: true,
    paperScoped: false,
    summary: 'List papers registered in Papilot with build state and open note count.',
    flags: {},
    inputSchema: { type: 'object', additionalProperties: false, properties: {} },
  },
  {
    noun: 'paper',
    verb: 'info',
    method: 'paper.info',
    readOnly: true,
    paperScoped: true,
    summary: 'Show details for the resolved paper (documents, format, build status, Git summary).',
    flags: {},
    inputSchema: { type: 'object', additionalProperties: false, properties: {} },
  },
  {
    noun: 'paper',
    verb: 'add',
    method: 'paper.add',
    readOnly: false,
    paperScoped: false,
    positional: ['path'],
    summary: 'Register an existing Git checkout (with HEAD) as a paper in Papilot.',
    flags: {
      name: { type: 'string', description: 'Optional display name for the paper.' },
    },
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        path: { type: 'string', description: 'Directory path (defaults to current working directory).' },
        name: { type: 'string', description: 'Optional display name.' },
      },
    },
  },
  {
    noun: 'build',
    verb: 'run',
    method: 'build.run',
    readOnly: false,
    paperScoped: true,
    summary: 'Compile the current paper document and return build status, PDF path, page count, and problem summary.',
    flags: {
      wait: { type: 'boolean', description: 'Wait for compilation to finish before returning.' },
      rebuild: { type: 'boolean', description: 'Force a fresh rebuild even if unchanged.' },
    },
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        wait: { type: 'boolean' },
        rebuild: { type: 'boolean' },
      },
    },
  },
  {
    noun: 'build',
    verb: 'status',
    method: 'build.status',
    readOnly: true,
    paperScoped: true,
    summary: 'Inspect the latest cached build status, build key, PDF path, and page count without triggering a build.',
    flags: {},
    inputSchema: { type: 'object', additionalProperties: false, properties: {} },
  },
  {
    noun: 'build',
    verb: 'problems',
    method: 'build.problems',
    readOnly: true,
    paperScoped: true,
    summary: 'List structured compilation errors and warnings (file, line, severity, message).',
    flags: {},
    inputSchema: { type: 'object', additionalProperties: false, properties: {} },
  },
  {
    noun: 'build',
    verb: 'locate',
    method: 'build.locate',
    readOnly: true,
    paperScoped: true,
    summary: 'Bidirectionally map between source file:line and compiled PDF page/coordinates.',
    flags: {
      file: { type: 'string', description: 'Repository-relative source file path.' },
      line: { type: 'integer', description: '1-based source line number (requires --file).' },
      page: { type: 'integer', description: '1-based PDF page number.' },
      x: { type: 'number', description: 'Normalized X coordinate (0-1, default 0.5).' },
      y: { type: 'number', description: 'Normalized Y coordinate (0-1, default 0.5).' },
    },
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        file: { type: 'string' },
        line: { type: 'integer', minimum: 1 },
        page: { type: 'integer', minimum: 1 },
        x: { type: 'number', minimum: 0, maximum: 1 },
        y: { type: 'number', minimum: 0, maximum: 1 },
      },
    },
  },
  {
    noun: 'pdf',
    verb: 'search',
    method: 'pdf.search',
    paperTool: 'paper_search',
    readOnly: true,
    paperScoped: true,
    positional: ['query'],
    summary: 'Search the compiled manuscript PDF for literal text across line breaks; returns opaque anchors.',
    flags: {
      page: { type: 'integer', description: 'Restrict search to one 1-based page.' },
      cursor: { type: 'string', description: 'Opaque continuation cursor from a previous result.' },
    },
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['query'],
      properties: {
        query: { type: 'string' },
        page: { type: 'integer', minimum: 1 },
        cursor: { type: 'string' },
      },
    },
  },
  {
    noun: 'pdf',
    verb: 'read',
    method: 'pdf.read',
    paperTool: 'paper_read',
    readOnly: true,
    paperScoped: true,
    summary: 'Read a bounded range of the compiled manuscript PDF by anchor, page, or cursor.',
    flags: {
      anchor: { type: 'string', description: 'Opaque anchor token from pdf search/read.' },
      page: { type: 'integer', description: '1-based page number to start reading from.' },
      cursor: { type: 'string', description: 'Opaque continuation cursor from a previous result.' },
    },
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        anchor: { type: 'string' },
        page: { type: 'integer', minimum: 1 },
        cursor: { type: 'string' },
      },
    },
  },
  {
    noun: 'notes',
    verb: 'list',
    method: 'notes.list',
    paperTool: 'annotations_list',
    readOnly: true,
    paperScoped: true,
    summary: 'List manuscript PDF notes with source locations, placement state, and content revisions. Defaults to open (unresolved, unsent) notes.',
    flags: {
      all: { type: 'boolean', description: 'Include both resolved and unresolved notes.' },
      resolved: { type: 'boolean', description: 'List only resolved notes.' },
      unresolved: { type: 'boolean', description: 'List only unresolved notes (default).' },
      'include-sent': { type: 'boolean', description: 'Include notes already sent to Papilot tasks.' },
      'include-deleted': { type: 'boolean', description: 'Include deleted notes.' },
      group: { type: 'string', description: 'Filter by color group (yellow, green, purple, orange, red).' },
      file: { type: 'string', description: 'Filter by source file path.' },
      cursor: { type: 'string', description: 'Opaque continuation cursor.' },
    },
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        all: { type: 'boolean' },
        resolved: { type: 'boolean' },
        unresolved: { type: 'boolean' },
        includeSent: { type: 'boolean' },
        includeDeleted: { type: 'boolean' },
        group: { type: 'string', enum: ['yellow', 'green', 'purple', 'orange', 'red'] },
        file: { type: 'string' },
        cursor: { type: 'string' },
      },
    },
  },
  {
    noun: 'notes',
    verb: 'show',
    method: 'notes.show',
    paperTool: 'annotation_read',
    readOnly: true,
    paperScoped: true,
    positional: ['id'],
    summary: 'Read the full comment and metadata of one manuscript note in bounded chunks.',
    flags: {
      rev: { type: 'string', description: 'Expected contentRevision for consistent multi-chunk reads.' },
      offset: { type: 'integer', description: 'Character offset into comment.' },
    },
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['id'],
      properties: {
        id: { type: 'string' },
        rev: { type: 'string' },
        offset: { type: 'integer', minimum: 0 },
      },
    },
  },
  {
    noun: 'notes',
    verb: 'add',
    method: 'notes.add',
    paperTool: 'annotation_create',
    readOnly: false,
    paperScoped: true,
    summary: 'Add a new review note on the compiled PDF using an opaque anchor and idempotent request ID.',
    flags: {
      anchor: { type: 'string', description: 'Opaque anchor token returned by pdf search or pdf read.' },
      'request-id': { type: 'string', description: 'Required stable idempotency key for this note.' },
      comment: { type: 'string', description: 'Comment text (required unless --group is set).' },
      group: { type: 'string', description: 'Optional color group (yellow, green, purple, orange, red).' },
      stamp: { type: 'string', description: 'Optional quick-note stamp (up to 40 chars).' },
    },
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['anchor', 'requestId'],
      properties: {
        anchor: { type: 'string' },
        requestId: { type: 'string' },
        comment: { type: 'string' },
        group: { type: 'string', enum: ['yellow', 'green', 'purple', 'orange', 'red'] },
        stamp: { type: 'string', maxLength: 40 },
      },
    },
  },
  {
    noun: 'notes',
    verb: 'resolve',
    method: 'notes.resolve',
    readOnly: false,
    paperScoped: true,
    positional: ['id'],
    summary: 'Mark a manuscript note as resolved (PR-style, non-destructive) with an optional resolution summary.',
    flags: {
      rev: { type: 'string', description: 'Required contentRevision from notes list/show.' },
      note: { type: 'string', description: 'Optional short summary of how the note was addressed.' },
      commit: { type: 'string', description: 'Optional Git commit hash referencing the fix.' },
    },
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['id', 'rev'],
      properties: {
        id: { type: 'string' },
        rev: { type: 'string' },
        note: { type: 'string', maxLength: 1000 },
        commit: { type: 'string', maxLength: 64 },
      },
    },
  },
  {
    noun: 'notes',
    verb: 'unresolve',
    method: 'notes.unresolve',
    readOnly: false,
    paperScoped: true,
    positional: ['id'],
    summary: 'Reopen a previously resolved manuscript note.',
    flags: {
      rev: { type: 'string', description: 'Required contentRevision from notes list/show.' },
    },
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['id', 'rev'],
      properties: {
        id: { type: 'string' },
        rev: { type: 'string' },
      },
    },
  },
  {
    noun: 'library',
    verb: 'list',
    method: 'library.list',
    paperTool: 'library_list',
    readOnly: true,
    paperScoped: true,
    summary: 'List bibliography entries cited by this paper and whether Papilot has each PDF.',
    flags: {
      cursor: { type: 'string', description: 'Opaque continuation cursor.' },
    },
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: { cursor: { type: 'string' } },
    },
  },
  {
    noun: 'library',
    verb: 'search',
    method: 'library.search',
    paperTool: 'library_search',
    readOnly: true,
    paperScoped: true,
    positional: ['query'],
    summary: 'Search PDFs of cited works for literal text across line breaks.',
    flags: {
      key: { type: 'string', description: 'Restrict search to one bibliography citekey.' },
      cursor: { type: 'string', description: 'Opaque continuation cursor.' },
    },
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['query'],
      properties: {
        query: { type: 'string' },
        key: { type: 'string' },
        cursor: { type: 'string' },
      },
    },
  },
  {
    noun: 'library',
    verb: 'read',
    method: 'library.read',
    paperTool: 'library_read',
    readOnly: true,
    paperScoped: true,
    positional: ['key'],
    summary: 'Read a bounded range of a cited work PDF by citekey, anchor, page, or cursor.',
    flags: {
      anchor: { type: 'string', description: 'Line anchor from library search/read.' },
      page: { type: 'integer', description: '1-based page number.' },
      cursor: { type: 'string', description: 'Opaque continuation cursor.' },
    },
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['key'],
      properties: {
        key: { type: 'string' },
        anchor: { type: 'string' },
        page: { type: 'integer', minimum: 1 },
        cursor: { type: 'string' },
      },
    },
  },
  {
    noun: 'citations',
    verb: 'list',
    method: 'citations.list',
    paperTool: 'citations_list',
    readOnly: true,
    paperScoped: true,
    summary: 'List paper sentences that cite works, with sentence IDs and existing verification verdicts.',
    flags: {
      key: { type: 'string', description: 'Filter to sentences citing one citekey.' },
      unchecked: { type: 'boolean', description: 'Only list sentences with unchecked works that have PDFs.' },
      cursor: { type: 'string', description: 'Opaque continuation cursor.' },
    },
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        key: { type: 'string' },
        unchecked: { type: 'boolean' },
        cursor: { type: 'string' },
      },
    },
  },
  {
    noun: 'citations',
    verb: 'record',
    method: 'citations.record',
    paperTool: 'citation_record',
    readOnly: false,
    paperScoped: true,
    summary: 'Record a citation verification verdict with PDF line-anchor evidence.',
    flags: {
      id: { type: 'string', description: 'Sentence ID from citations list.' },
      key: { type: 'string', description: 'Cited work citekey.' },
      verdict: { type: 'string', description: 'supported | partial | unsupported | unclear' },
      note: { type: 'string', description: 'Brief explanation of the verdict.' },
      evidence: { type: 'string[]', description: 'Repeatable start:end evidence range (e.g. p2.l10:p2.l14).' },
      'pdf-hash': { type: 'string', description: 'Optional cited-work PDF hash from citations list / library search to guard against PDF replacement.' },
    },
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['id', 'key', 'verdict', 'note'],
      properties: {
        id: { type: 'string' },
        key: { type: 'string' },
        verdict: { type: 'string', enum: ['supported', 'partial', 'unsupported', 'unclear'] },
        note: { type: 'string' },
        pdfHash: { type: 'string' },
        evidence: {
          type: 'array',
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['start', 'end'],
            properties: { start: { type: 'string' }, end: { type: 'string' } },
          },
        },
      },
    },
  },
  {
    noun: 'diff',
    verb: 'build',
    method: 'diff.build',
    readOnly: false,
    paperScoped: true,
    summary: 'Build a fresh HEAD-to-working-tree PDF comparison in Papilot for human visual review.',
    flags: {
      wait: { type: 'boolean', description: 'Wait until the matching comparison round finishes building.' },
    },
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: { wait: { type: 'boolean' } },
    },
  },
  {
    noun: 'diff',
    verb: 'status',
    method: 'diff.status',
    readOnly: true,
    paperScoped: true,
    summary: 'Show current HEAD-to-working-tree comparison units, dirty files, merge status, and Papilot UI review URL.',
    flags: {},
    inputSchema: { type: 'object', additionalProperties: false, properties: {} },
  },
  {
    noun: 'diff',
    verb: 'open',
    method: 'diff.open',
    readOnly: true,
    paperScoped: true,
    summary: 'Return (and optionally open in the host browser) the Papilot Changes visual diff URL.',
    flags: {
      'no-browser': { type: 'boolean', description: 'Return the URL without launching a browser.' },
    },
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: { noBrowser: { type: 'boolean' } },
    },
  },
  {
    noun: 'memory',
    verb: 'list',
    method: 'memory.list',
    paperTool: 'memory_list',
    readOnly: true,
    paperScoped: true,
    summary: 'List paper-scoped writing preferences (paper and shared scopes only; personal scope is never read).',
    flags: {},
    inputSchema: { type: 'object', additionalProperties: false, properties: {} },
  },
];

export function findCommandSpec(noun, verb) {
  return CLIENT_COMMANDS.find(cmd => cmd.noun === noun && (cmd.verb === verb || (cmd.verb === null && !verb))) || null;
}

export function commandsForNoun(noun) {
  return CLIENT_COMMANDS.filter(cmd => cmd.noun === noun);
}

export const SKILL_MD = `# Papilot CLI Skill

Use \`papilot\` to collaborate with a running local Papilot workspace on an academic manuscript.
All paper commands output one JSON object to \`stdout\`: \`{"ok":true,"data":...}\` or \`{"ok":false,"error":{code,message,hint,retryable,nextArgs}}\`.

## Standard Workflow
1. **Orient first**: Run \`papilot status\` to confirm the connected instance, resolved paper, active document, build state, and open note count.
2. **Read writing preferences**: Run \`papilot memory list\` (paper + shared scopes) before editing prose.
3. **Read open PDF notes**: Run \`papilot notes list\` (defaults to unresolved, unsent notes). Each note includes \`source: { file, lines }\`, \`placement\`, and \`contentRevision\`.
4. **Edit source directly**: Edit the \`.tex\`, \`.typ\`, or \`.md\` files in the registered checkout using your normal file tools.
5. **Compile & verify**: Run \`papilot build run --wait\`, then inspect \`papilot build problems\` if errors or warnings appear. Use \`papilot build locate\` to map between source lines and PDF pages.
6. **Resolve handled notes**: After verifying your edit, mark each addressed note with \`papilot notes resolve <id> --rev <contentRevision> --note "Brief summary"\`. Never delete author notes.
7. **Hand off visual diff**: Run \`papilot diff build --wait\` (or \`papilot diff status\`) and share the returned Papilot UI \`url\` so the author can visually review and stage/revert changes.
8. **Verify citations**: Use \`papilot library search\` / \`read\` and \`papilot citations list\` / \`record\` to ground claims in cited PDFs.

## Rules & Pitfalls
- **Pass complex LaTeX/Unicode safely**: Use \`--input -\` (stdin JSON) or \`--input @file.json\` to avoid shell quoting bugs.
- **Handle stale state (exit 4)**: If \`error.retryable\` is \`true\` (\`STALE_PDF\`, \`STALE_REVISION\`, \`STALE_SENTENCE\`), re-read/re-search with the latest snapshot and retry.
- **Leaving review comments**: Get an opaque \`anchor\` from \`papilot pdf search\` or \`pdf read\`, then pass \`--anchor\` and a stable \`--request-id\` to \`papilot notes add\`.
- **Worktrees**: Papilot matches exact Git checkouts. If you are in an unregistered worktree, register it with \`papilot paper add .\` or switch to the registered checkout.
- **Discover exact arguments**: Run \`papilot schema <noun> <verb>\` (offline, no server required).
`;

export const GROUPED_HELP = `Usage: papilot <command> [options]

Run Papilot:
  papilot                      Start Papilot at http://127.0.0.1:7274
  papilot --headless           Start in headless server mode (PAPILOT_HEADLESS=1)
  papilot connect login        Sign in via browser device flow and link for remote access
  papilot connect status       Show Papilot Connect account, tunnel, and cloudflared status
  papilot doctor               Check local environment requirements
  papilot demo                 Add the example paper, then start
  papilot codex <args>         Run Codex with Papilot's managed Codex binary
  papilot service install      Run Papilot in the background (macOS launchd / Linux systemd)
  papilot service stop         Stop the background service
  papilot service restart      Restart the background service
  papilot service status       Show background service status
  papilot service logs         Show recent background service logs
  --label <name>               Computer label for Papilot Connect (PAPILOT_CONNECT_LABEL)
  --port <number>              Listen on another local port (PAPILOT_PORT)
  --version                    Print the version

Work on a paper (JSON output to stdout; add --pretty for indented JSON):
  papilot status [--all]       Show connected server, paper, build state, and open note count
  papilot paper <list|info|add>
  papilot build <run|status|problems|locate>
  papilot pdf <search|read>
  papilot notes <list|show|add|resolve|unresolve>
  papilot library <list|search|read>
  papilot citations <list|record>
  papilot diff <build|status|open>
  papilot memory list
  papilot schema [noun] [verb] Print machine-readable JSON schemas (offline)
  papilot skill                Print external-agent SKILL.md workflow guide (offline)

Global options (paper commands):
  --data <folder>              Target a specific Papilot data folder (PAPILOT_DATA)
  --instance <id>              Target a specific running instance ID
  --paper <id|path>            Target a specific registered paper
  --doc <relpath>              Target a specific root document in a multi-document paper
  --input <-|@file|json>       Pass command arguments as JSON without shell quoting
  --pretty                     Pretty-print JSON output`;
