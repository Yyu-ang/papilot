import { PaperTools, searchPaper, type LibraryAccess } from './paper-tools.ts';
import type { ExtractedAnnotation } from './annotated-pdf.ts';
import { agentToolError } from './agent-tool-bridge.ts';
import { desktopBrowserConfig, isDesktopBrowserAvailable, readDesktopBrowserDownload } from './writer/browser-client.ts';
import { buildActivityReport, type ActivityEventRow } from './activity.ts';
import { canonicalGroup, isNoteGroup, regroupAnnotation, sameAnnotationGroup } from '../note-groups.ts';
import { isCommitMessageLanguage, type CommitMessageLanguage } from '../commit.ts';
import { AGENT_NAMES, isManualAgent, noteAlternativeRange, NOTE_ALTERNATIVE_RANGES, validLanes, validRacers, validRoute, validRoutes, taskFinished, type CollaborationRoute, type InFlightMark } from '../shared.ts';
import Fastify from 'fastify';
import compress from '@fastify/compress';
import multipart from '@fastify/multipart';
import staticFiles from '@fastify/static';
import { registerImportUpload } from './import-upload.ts';
import { listFolders, nearestFolder } from './folders.ts';
import { isLocalRequest } from './security.ts';
import { chooseFolder, closeFolderPicker } from './folder-picker.ts';
import rateLimit from '@fastify/rate-limit';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import type { ServerResponse } from 'node:http';
import { registerFrontend } from './frontend.ts';
import type { Store } from './store.ts';
import type { TaskNoteContext, Workspace } from './workspace.ts';
import { applyWorkspaceDefault, readWorkspaceDefault, readWorkspacePath, writeWorkspaceDefault, writeWorkspacePath } from './workspace-path.ts';
import { WriterAgent } from './writer/agent.ts';
import { AGENT_TURN, reviewClient, retryReviewRead, allowedReviewRoute, rewriteReviewHtml, rewriteReviewJson, confirmedReviewResponse, annotateReviewState, taskRoute } from './review.ts';
import { cancelProjectSpeculations, cancelSpeculativePapers, cancelTaskSpeculations, fullPaperPdf, fullPaperSource, invalidateRoundInfo, nextPaperPass, paperBuildPdf, paperPassPdf, releaseRoundSpeculation, rememberRoundInfo, reserveRoundSpeculation, retainedPaperBuild, retainedPaperPdf, speculateRound, speculateRoundPapers } from './pdf.ts';
import { withNotePages } from './note-pages.ts';
import { type ChangeAction, Changes } from './changes.ts';
import { citationChecks, citationSuggestions, citations, currentSuggestions, confirmEntry, forgetFinding, library, libraryInputs, libraryReport, recordFinding, stopLibrary, type ReferenceCheckerLike } from './references.ts';
import { QuickCitationChecks } from './citation-check.ts';
import { evidenceMarks, pdfText, suggestionMarks } from './evidence-marks.ts';
import type { ReviewSnapshot } from './ai-review.ts';
import type { Library } from './library.ts';
import { plain } from '../../engine/src/core/verify.ts';
import { type Manuscripts, bibQuoteFragments, findBibEntrySource, findBibliographyCommand, findQuoteSource, gitAbortMerge, gitCommit, gitDiff, gitDiscard, gitFinishMerge, gitIgnore, gitRemote, gitStage, gitStatus, gitSync } from './manuscript.ts';
import { gitHistory, gitVersion, gitVersionDiff, gitRestoreVersion, versionHash } from './git-history.ts';
import { ServerInputHistory } from './input-history.ts';
import { locateSource, placeCompiledSource, placeSource, readFile, saveSource } from './manuscript-source.ts';
import { sourceCompletions } from './manuscript-completions.ts';
import { compileTypstPreview } from './typst-preview.ts';
import { HtmlReading } from './html-reading.ts';
import { Precompiler } from './precompile.ts';
import { resolveAnnotationSource } from './html-anchors.ts';
import { captureAnchor, resolveAnchors, isSourceAnchor } from './manuscript-anchors.ts';
import { gitOverview } from './git-overview.ts';
import { findSkill, listedSkill, loadSkills } from './skills.ts';
import { documentFormat } from './paper-format.ts';
import { registerSkillRoutes } from './skill-routes.ts';
import { SkillLibrary } from './skill-library.ts';
import { registerMemoryRoutes } from './memory-routes.ts';
import { registerThemeRoutes } from './themes.ts';
import { type Listener, equals, getTunnelSession, guard } from './access.ts';
import { isTaskReviewNote, isAgentId, isAnchorPrecision, isMarkKind, readTextSpan, normalizeFavoriteModels, PRESET_QUICK_NOTES, QUICK_NOTE_LIMIT, validateQuickNotes, type AgentId, type AnchorPrecision, type Annotation, type EvidenceMark, type FollowUpBehavior, type LibraryReport, type AnnotationBatch, type AnnotationBatchResult, type NoteReturnState, type NoteSummary, type PdfAnnotationImportResult, type QuickNote, type SourceFile, type Task } from '../shared.ts';
import type { SourceFileRead } from '../../engine/src/types.ts';
import { parseGroupInstructions } from '../note-groups.ts';
import { noteOptionContext, noteOptionsKey, replacesProposal } from './note-options.ts';
import { notesForRejection, taskNoteResults } from './note-results.ts';
import { assistantSummary } from './note-links.ts';
import type { Updates } from './updates.ts';
import { Diagnostics } from './diagnostics.ts';
import { clientDiagnosticsEnabled, registerClientDiagnostics } from './client-diagnostics.ts';
import { attachmentIds } from './attachments.ts';
import { parseBrowserResources } from './browser-resources.ts';
import { PaperImports, openFolder } from './imports.ts';
import { DocumentSync, MARKDOWN_FILE, documentAssetPath } from './documents.ts';
import { checkDocument, chooseDocument, createRepositoryFolder, deleteRepositoryEntry, noteDocumentFilter, readRepositoryRawFile, renameRepositoryEntry, repositoryFiles, repositoryFolders, revealRepositoryPath, uploadRepositoryFiles } from './repository-files.ts';
import { PaperCreations } from './create-paper.ts';
import { Universe } from './universe.ts';
import { DATA, pageViewDir } from './paths.ts';
import { registerAiReviewRoutes } from './ai-review-routes.ts';
import { PDF_SEND_OPTIONS } from './pdf-send.ts';
import { resolveReviewPdf } from './ai-review.ts';
import { detectLatex, detectPhitex, detectTypst } from './latex-installation.ts';
import { readCompiler, writeCompiler } from '../../engine/src/core/config.ts';
import { isPreviewMode } from '../../engine/src/core/preview-mode.ts';
import { clearSystemRequirementsCache, systemRequirements } from './system-requirements.ts';
import { ManagedGitInstaller, type ManagedGitInstallResult } from './managed-git.ts';
import { findExecutable } from '../../bin/agent-paths.mjs';
import { OverleafService } from './overleaf/service.ts';
import { registerOverleafRoutes } from './overleaf/routes.ts';
import { resolveHostChrome, type HostChromeConfig } from './host-chrome.ts';
import type { ConnectService } from './connect/service.ts';
import { RemoteMcpService } from './remote-mcp.ts';
import { StaticMcpBearerStore, authenticateStaticBearer, staticBearerStatus, type RemoteSession } from './remote-session-store.ts';
import { EdgeDeviceClient, normalizeEdgeOrigin } from './edge-device.ts';
import { EdgeLink } from './edge-link.ts';
import { resolveWorkspaceRootIds } from './workspace-roots.ts';
import { isRemoteProxiedRequest, registerConnectRoutes } from './connect/routes.ts';
import { isConnectTunnelRequest } from './security.ts';
import { registerLanRoutes, type LanAccess } from './lan.ts';

const importsByWorkspace = new WeakMap<Workspace, PaperImports>();
const overleafByWorkspace = new WeakMap<Workspace, OverleafService>();
const creationsByWorkspace = new WeakMap<Workspace, PaperCreations>();
const inputHistoryByStore = new WeakMap<Store, ServerInputHistory>();
function commitMessageLanguage(value: unknown): CommitMessageLanguage {
  if (value === undefined) return 'auto';
  if (!isCommitMessageLanguage(value)) throw new Error('Choose a supported commit message language.');
  return value;
}
// A review write's reply does not wait for the task's summary to be read
// again: that runs right after it, once at a time per task, and once more
// for writes that arrive meanwhile. The review page's reads of the task wait
// for it, so its next poll shows what the reply used to. The workspace does
// not wait, since one slow engine would hold every paper's state: the
// summary's update announces itself through the event stream.
const settling = new WeakMap<Workspace, Map<string, { done: Promise<void>; again: boolean }>>();
function settle(workspace: Workspace, taskId: string) {
  let tasks = settling.get(workspace);
  if (!tasks) settling.set(workspace, tasks = new Map());
  const running = tasks.get(taskId);
  if (running) { running.again = true; return; }
  const entry = { done: Promise.resolve(), again: false };
  entry.done = (async () => {
    try { do { entry.again = false; await workspace.refresh(taskId); } while (entry.again); }
    finally { tasks.delete(taskId); }
  })().catch(() => undefined);
  tasks.set(taskId, entry);
}
async function settled(workspace: Workspace, taskId: string) {
  await settling.get(workspace)?.get(taskId)?.done;
}

// Git writes to one repository run one at a time; each returns the new status.
// Concurrent requests from browser tabs share the same queue.
export function gitQueue() {
  const queue = new Map<string, Promise<unknown>>();
  const serialGit = function serialGit<T>(projectId: string, work: () => Promise<T>) {
    const run = (queue.get(projectId) || Promise.resolve()).catch(() => {}).then(work);
    queue.set(projectId, run);
    return run.finally(() => { if (queue.get(projectId) === run) queue.delete(projectId); });
  };
  return Object.assign(serialGit, { get busy() { return queue.size > 0; }, busyFor: (projectId: string) => queue.has(projectId) });
}

// Quick notes as one person saved them: up to eight, each with a unique id.
// A preset may keep only its id; one added in settings needs a name for the
// wheel and an instruction for the agent.
// Where a comment on the task's PDF reader was: a page, its lines, and the
// review round's, manuscript preview's or build's PDF it was made on.
function notePaper(value: unknown, rounds: number): NonNullable<NoteSummary['paper']> {
  const paper = value as Record<string, unknown> | null, invalid = () => new Error('Invalid note location.');
  if (!paper || typeof paper !== 'object' || !Number.isSafeInteger(paper.page) || (paper.page as number) < 0 || !Array.isArray(paper.rects) || !paper.rects.length || paper.rects.length > 200) throw invalid();
  const rects = paper.rects.map(rect => {
    if (!Array.isArray(rect) || rect.length !== 4 || !rect.every(v => typeof v === 'number' && v >= 0 && v <= 1) || rect[2] < rect[0] || rect[3] < rect[1]) throw invalid();
    return rect as [number, number, number, number];
  });
  if (paper.round !== undefined && (!Number.isSafeInteger(paper.round) || (paper.round as number) < 1 || (paper.round as number) > rounds)) throw invalid();
  if (paper.side !== undefined && paper.side !== 'before' && paper.side !== 'after') throw invalid();
  if (paper.key !== undefined && (typeof paper.key !== 'string' || !/^[0-9a-f]{16,64}$/.test(paper.key))) throw invalid();
  if (paper.build !== undefined && (typeof paper.build !== 'string' || !/^[0-9a-f]{32}$/.test(paper.build))) throw invalid();
  if (paper.noImage !== undefined && typeof paper.noImage !== 'boolean') throw invalid();
  return { page: paper.page as number, rects, ...(paper.round ? { round: paper.round as number } : paper.key ? { key: paper.key as string } : paper.build ? { build: paper.build as string } : {}), ...(paper.side ? { side: paper.side as 'before' | 'after' } : {}), ...(paper.noImage ? { noImage: true } : {}) };
}
function noteChat(value: unknown): NonNullable<NoteSummary['chat']> {
  const chat = value as Record<string, unknown> | null, invalid = () => new Error('Invalid note location.');
  if (!chat || typeof chat !== 'object') throw invalid();
  const itemId = typeof chat.itemId === 'string' ? chat.itemId.trim() : '';
  const speaker = typeof chat.speaker === 'string' ? chat.speaker.trim() : '';
  if (!itemId || itemId.length > 200 || !speaker || speaker.length > 120) throw invalid();
  if (!Number.isSafeInteger(chat.createdAt) || (chat.createdAt as number) < 0) throw invalid();
  let offsets: { startOffset: number; endOffset: number } | undefined;
  if (chat.startOffset !== undefined || chat.endOffset !== undefined) {
    if (!Number.isSafeInteger(chat.startOffset) || !Number.isSafeInteger(chat.endOffset)
      || (chat.startOffset as number) < 0 || (chat.endOffset as number) <= (chat.startOffset as number)) throw invalid();
    offsets = { startOffset: chat.startOffset as number, endOffset: chat.endOffset as number };
  }
  return { itemId, speaker, createdAt: chat.createdAt as number, ...offsets };
}
function readQuickNotes(value: unknown): QuickNote[] {
  const valid = validateQuickNotes(value);
  if (!valid) throw new Error('Invalid quick notes.');
  return valid;
}

const DEFAULT_PRESET_QUICK_NOTES: QuickNote[] = PRESET_QUICK_NOTES.map(id => ({ id }));
function isDefaultPresetQuickNotes(notes: QuickNote[]): boolean {
  return notes.length === DEFAULT_PRESET_QUICK_NOTES.length
    && notes.every((note, index) => note.id === DEFAULT_PRESET_QUICK_NOTES[index]!.id && !note.label && !note.instruction && !note.icon);
}

function mergeConcurrentQuickNotes(
  base: QuickNote[] | undefined,
  local: QuickNote[] | undefined,
  current: QuickNote[] | undefined,
): { ok: true; value: QuickNote[] | undefined } | { ok: false; error: string } {
  const bList = base ?? DEFAULT_PRESET_QUICK_NOTES;
  const lList = local ?? DEFAULT_PRESET_QUICK_NOTES;
  const rList = current ?? DEFAULT_PRESET_QUICK_NOTES;
  const baseMap = new Map(bList.map(item => [item.id, item]));
  const localMap = new Map(lList.map(item => [item.id, item]));
  const remoteMap = new Map(rList.map(item => [item.id, item]));
  const sameOrder = (a: string[], b: string[]) => a.length === b.length && a.every((id, idx) => id === b[idx]);
  const bIds = bList.map(item => item.id);
  const lIds = lList.map(item => item.id);
  const rIds = rList.map(item => item.id);
  const localReordered = !sameOrder(lIds.filter(id => baseMap.has(id)), bIds.filter(id => localMap.has(id)));
  const remoteReordered = !sameOrder(rIds.filter(id => baseMap.has(id)), bIds.filter(id => remoteMap.has(id)));
  const localChanged = JSON.stringify(lList) !== JSON.stringify(bList);
  const remoteChanged = JSON.stringify(rList) !== JSON.stringify(bList);
  const orderedIds: string[] = [];
  const seen = new Set<string>();
  const sources = (localChanged && !remoteChanged) || (localReordered && !remoteReordered)
    ? [lList, rList, bList]
    : [rList, lList, bList];
  for (const list of sources) {
    for (const item of list) {
      if (!seen.has(item.id)) {
        seen.add(item.id);
        orderedIds.push(item.id);
      }
    }
  }
  const out: QuickNote[] = [];
  for (const id of orderedIds) {
    const b = baseMap.get(id);
    const l = localMap.get(id);
    const r = remoteMap.get(id);
    const sameLB = JSON.stringify(l ?? null) === JSON.stringify(b ?? null);
    const sameRB = JSON.stringify(r ?? null) === JSON.stringify(b ?? null);
    if (!sameLB) {
      if (l !== undefined) out.push(l);
    } else if (!sameRB) {
      if (r !== undefined) out.push(r);
    } else if (l !== undefined) {
      out.push(l);
    }
  }
  if (out.length > QUICK_NOTE_LIMIT) {
    return { ok: false, error: 'Quick notes exceed the sync limit.' };
  }
  const finalList = out.length > 0 ? out : (lList.length > 0 ? lList : rList);
  return { ok: true, value: isDefaultPresetQuickNotes(finalList) ? undefined : finalList };
}

export interface AppOptions {
  universe?: Universe;
  listener: Listener; store: Store; workspace: Workspace; manuscripts: Manuscripts; changes?: Changes;
  csrf: string; serialGit: ReturnType<typeof gitQueue>; dist: string | null; version: string;
  connectReview?: typeof reviewClient;
  updates?: Updates; updateInstance?: string;
  desktopInstance?: string;
  prepareDemo?: () => Promise<void>;
  diagnostics?: Diagnostics;
  /** Geometry reports from the PDF reader; defaults to PAPILOT_CLIENT_DIAGNOSTICS=1. */
  clientDiagnostics?: boolean;
  /** HTML reading service; injectable so tests can observe prewarm calls. */
  htmlReading?: HtmlReading;
  /** Background precompilation quiet time and retry delay; tests shorten them. */
  precompileIdleMs?: number;
  precompileProbeMs?: number;
  latexInstallation?: typeof detectLatex;
  typstInstallation?: typeof detectTypst;
  phitexVersion?: typeof detectPhitex;
  systemRequirements?: typeof systemRequirements;
  gitInstaller?: Pick<ManagedGitInstaller, 'supported' | 'installing' | 'install'> & Partial<Pick<ManagedGitInstaller, 'status' | 'progress' | 'inspect' | 'switchSource' | 'remove' | 'cancel'>>;
  overleaf?: OverleafService;
  library?: Library;
  referenceChecker?: ReferenceCheckerLike;
  singlePaper?: boolean;
  hostChrome?: HostChromeConfig | null;
  connect?: ConnectService;
  lan?: LanAccess;
  /** Base retry backoff for transient review warm-up failures (default 15 s). */
  warmRetryMs?: number;
  remoteMcp?: RemoteMcpService;
  /** Enrolled Edge device client; injectable so tests can use a fake Edge. */
  edgeDevice?: EdgeDeviceClient;
  /** Exposes wired server capabilities to the dedicated local CLI RPC server. */
  onCliReady?: (cli: { paperTools: PaperTools; library: LibraryAccess; syncDocument: (projectId: string) => void }) => void;
}

// Serve the local workspace, including authenticated personal Tailscale access.
export async function buildApp(options: AppOptions) {
  const { listener, store, workspace, manuscripts, serialGit } = options, connectReview = options.connectReview || reviewClient;
  // The global default task worktrees folder chosen in Settings. Repositories
  // with their own setting keep it; this only fills the shared fallback.
  applyWorkspaceDefault(store);
  // HTML reading conversions, shared by the html routes and the manuscript
  // route's background prewarm. The task center is shared by every job source.
  const taskCenter = manuscripts.taskCenter;
  const htmlReading = options.htmlReading ?? new HtmlReading({ taskCenter });
  if (!htmlReading.taskCenter) htmlReading.taskCenter = taskCenter;
  const changes = options.changes || new Changes(fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-changes-')));
  changes.taskCenter = taskCenter;
  const precompileEnabled = () => store.preference<boolean>('precompile-background') !== false;
  const precompiler = new Precompiler({
    changes, htmlReading, manuscripts,
    enabled: precompileEnabled,
    project: id => { try { const project = store.project(id); return { root: project.path }; } catch { return undefined; } },
    document: async id => { try { const project = store.project(id); return await manuscripts.document(id, project.path); } catch { return undefined; } },
    ...(options.precompileIdleMs !== undefined ? { idleMs: options.precompileIdleMs } : {}),
    ...(options.precompileProbeMs !== undefined ? { probeMs: options.precompileProbeMs } : {}),
  });
  const annotationChanged = (projectId: string) => precompiler.notify(projectId, 'annotation');
  store.on('annotation', annotationChanged);
  let inputHistory = inputHistoryByStore.get(store);
  if (!inputHistory) { inputHistory = new ServerInputHistory(store.file); inputHistoryByStore.set(store, inputHistory); }
  const diagnostics = options.diagnostics || new Diagnostics();
  let imports = importsByWorkspace.get(workspace);
  if (!imports) { imports = new PaperImports(manuscripts, DATA, root => Boolean(workspace.projectByPath(root))); importsByWorkspace.set(workspace, imports); }
  // Papers linked to Overleaf projects sync while the server runs. Files
  // Overleaf changes reach an open manuscript view at once.
  let overleaf = options.overleaf ?? overleafByWorkspace.get(workspace), ownsOverleaf = false;
  if (!overleaf) {
    const service = overleaf = new OverleafService(path.join(DATA, 'overleaf'), store, () => manuscripts.emit('change'));
    overleafByWorkspace.set(workspace, service);
    const paperImports = imports;
    imports.overleaf = { download: (url, root) => service.download(url, root), finish: (link, register) => service.finishImport(link, register), discard: link => service.discard(link) };
    service.start(link => paperImports.holdsLink(link));
    ownsOverleaf = true;
  }
  let creations = creationsByWorkspace.get(workspace);
  let universe = options.universe;
  if (!universe) try { universe = new Universe(); } catch { /* An invalid PAPILOT_UNIVERSE_URL leaves only the blank paper. */ }
  if (!creations) { creations = new PaperCreations(DATA, universe); creationsByWorkspace.set(workspace, creations); }
  workspace.importsBusy = () => imports!.busy || creations!.busy;
  // Whether rounds list what each edit changes elsewhere, such as the uses of
  // a macro: the choice in Settings, off by default, since finding
  // which combination reproduces a change needs additional compilations.
  // Task rounds and the manuscript's Changes both follow it.
  const indirectChanges = () => store.preference<boolean>('indirect-changes') === true;
  workspace.indirectChanges = changes.indirectChanges = indirectChanges;
  // MCP switches from Settings: local tools default on; remote MCP (the
  // local endpoint plus the outbound Edge link) defaults off.
  const localMcpEnabled = () => store.preference<boolean>('mcp-local-enabled') !== false;
  const remoteMcpEnabled = () => store.preference<boolean>('mcp-remote-enabled') === true;
  workspace.localMcpEnabled = localMcpEnabled;
  // An AI review resumed after a restart compiles its copy here too.
  // A task's document as the store has it now: a running turn may have
  // started before the paper first switched documents and stamped it.
  const taskDocument = (task: Task) => store.findTask(task.id)?.document ?? task.document;
  workspace.prepareReview = (task, worktree) => manuscripts.captureReview(store.project(task.projectId).path, worktree, task.id, task.document, task.projectId);
  workspace.resolveReviewPdf = (task, snapshot) => resolveReviewPdf(store, manuscripts, task, snapshot);
  workspace.sourcePages = (task, file, lines) => manuscripts.sourcePages(task.projectId, file, lines, taskDocument(task));
  workspace.paperBuild = task => manuscripts.paperBuild(task.projectId, taskDocument(task));
  // One literature library serves every paper; agents read the PDFs of the
  // works their paper cites.
  const papers = () => options.library ?? library();
  const paperLibraryAccess: LibraryAccess = {
    works: async projectId => {
      const { entries } = await libraryInputs(store.project(projectId).path, false), shelf = papers();
      return entries.map(input => {
        const found = shelf.pdfOf(input), field = (name: string) => plain(input.fields[name] ?? '');
        const names = field('author').split(/\s+and\s+/).filter(Boolean);
        return { key: input.key, title: field('title'), authors: names.length > 3 ? `${names.slice(0, 3).join('; ')} et al.` : names.join('; '), year: field('year') || field('date').slice(0, 4),
          pdf: Boolean(found), pdfHash: found?.hash ?? null, pages: found?.pdf.pages ?? null, lines: () => found ? shelf.text(found.hash) : Promise.resolve(null) };
      });
    },
    // A PDF an agent found goes to the entry, checked like any copy found by DOI or title.
    add: async (projectId, key, url) => {
      const { entries } = await libraryInputs(store.project(projectId).path, false);
      const input = entries.find(entry => entry.key === key);
      if (!input) throw new Error(`No bibliography entry has the key ${key}. Use library_list.`);
      const { pages } = await papers().addFrom(url, input);
      return { pages };
    },
    addBrowserDownload: async (projectId, key, downloadId) => {
      const browserCfg = desktopBrowserConfig();
      if (!browserCfg) throw agentToolError('Importing PDFs from the built-in browser requires native Papilot Desktop with the browser bridge enabled.');
      const { entries } = await libraryInputs(store.project(projectId).path, false);
      const input = entries.find(entry => entry.key === key);
      if (!input) throw agentToolError(`No bibliography entry has the key ${key}. Use library_list.`);
      const downloaded = await readDesktopBrowserDownload(browserCfg, projectId, downloadId);
      const { pages } = await papers().addFromBytes(downloaded.bytes, input, downloaded.url);
      return { pages };
    },
    citations: async projectId => (await citations(store.project(projectId).path, papers())).sentences,
    record: (projectId, record, taskId) => recordFinding(store.project(projectId).path, record, papers(), taskId),
  };
  const paperTools = new PaperTools(store, manuscripts, id => workspace.annotationSending(id), paperLibraryAccess, { memory: () => workspace.memory, changed: projectId => refreshManuscript(projectId) });
  workspace.paperTools = async (...args) => {
    const result = await paperTools.call(...args);
    if (['annotation_create', 'annotation_update', 'annotation_delete', 'annotation_restore'].includes(args[1])) manuscripts.emit('change');
    return result;
  };
  // Default 4 MiB cap protects buffered JSON routes from unbounded RAM growth;
  // larger JSON endpoints set explicit per-route limits and file uploads stream.
  const app = Fastify({ logger: false, bodyLimit: 4 * 1024 * 1024 });
  if (!options.library) app.addHook('onClose', async () => { await stopLibrary(); });
  if (ownsOverleaf) app.addHook('onClose', async () => { await overleaf.stop(); });
  const buildSettingsChanged = (projectId: string) => changes.buildSettingsChanged(projectId);
  manuscripts.on('build-settings', buildSettingsChanged);
  app.addHook('onClose', async () => { manuscripts.off('build-settings', buildSettingsChanged); });
  app.addHook('onClose', async () => { store.off('annotation', annotationChanged); precompiler.stop(); htmlReading.close?.(); });
  guard(app, { listener, csrf: options.csrf, connect: options.connect });
  // Remote MCP follows whshang/herdr-mcp: OAuth and device registration live
  // at the Cloudflare Edge, and this computer is an enrolled device plus
  // operator. There is no local authorization server and no per-paper token.
  const staticBearer = new StaticMcpBearerStore(DATA);
  const edgeDevice = options.edgeDevice ?? new EdgeDeviceClient(DATA);
  const remoteMcp = options.remoteMcp ?? new RemoteMcpService({
    store, workspace, manuscripts, serialGit, version: options.version,
    readOnly: process.env.PAPILOT_MCP_READONLY === '1',
    auditLog: `${DATA}/remote-mcp-audit.jsonl`,
  });
  const updateRequests = new WeakMap<object, () => void>();
  app.addHook('onRequest', async (request, reply) => {
    if (!options.updates || !/^\/(api|review)\//.test(request.url) || /^\/api\/(?:updates(?:\/|$)|health(?:\?|$)|events(?:\?|$)|state(?:\?|$))/.test(request.url)) return;
    if (options.updates.restarting) return reply.code(503).header('Retry-After', '3').send({ error: 'Papilot is restarting after an update. Please wait a moment.' });
    const release = options.updates.enter(); updateRequests.set(request, release); reply.raw.once('close', release);
  });
  app.addHook('onResponse', async request => { updateRequests.get(request)?.(); });
  const projectRequests = new WeakMap<object, () => void>();
  app.addHook('preHandler', async request => {
    const resource = request.routeOptions.config.resource, params = request.params as Record<string, string>;
    if (!resource) return;
    const id = 'project' in resource ? (resource.from === 'body' ? request.body as Record<string, string> : params)?.[resource.project]
      : 'task' in resource ? store.taskProject(params[resource.task])
      : store.taskProject(workspace.requests.get(params[resource.request])?.taskId || '');
    if (id) projectRequests.set(request, workspace.enterProjectRequest(id));
  });
  app.addHook('onSend', async (request, _reply, payload) => { projectRequests.get(request)?.(); return payload; });
  const refreshManuscript = (projectId: string) => {
    try {
      const project = store.project(projectId);
      void manuscripts.refresh(project.id, project.path).catch(() => undefined).finally(() => precompiler.notify(projectId, 'other'));
    } catch { /* The paper is gone. */ }
  };
  // Markdown documents open from a mirror kept in step with the author's file.
  const documentSync = new DocumentSync(refreshManuscript, id => serialGit.busyFor(id) || workspace.writingPaper(id));
  for (const paper of store.projects()) documentSync.watch(paper);
  app.addHook('onClose', async () => documentSync.stop());
  options.onCliReady?.({ paperTools, library: paperLibraryAccess, syncDocument: projectId => { documentSync.syncNow(projectId); } });
  const withDocumentSync = async <T>(projectId: string, work: () => Promise<T>, check?: () => void): Promise<T> => {
    documentSync.syncNow(projectId);
    check?.();
    try { return await work(); }
    finally { documentSync.syncNow(projectId); }
  };
  // Refresh when a Git action or a decision on the paper's own uncommitted
  // changes can have changed its files. A task changes them when it is
  // applied, or, for one that writes accepted changes directly, once its
  // last pending change is decided ('decided' below).
  const WRITES = /^\/api\/projects\/:id\/git\/(?!history\/)|^\/api\/projects\/:id\/manuscript\/html\/changes\/(?:decide|undo)$|^\/review\/:projectId\/api\/changes\/(?:decide|undo)$/;
  app.addHook('onResponse', async (request, reply) => {
    if (isRemoteProxiedRequest(request)) return;
    if (request.method !== 'POST' || reply.statusCode >= 400 || !WRITES.test(request.routeOptions.url || '')) return;
    const params = (request.params || {}) as Record<string, string>;
    refreshManuscript(params.projectId ?? params.id);
  });
  app.addHook('onError', async request => { projectRequests.get(request)?.(); });
  await app.register(compress);
  app.setErrorHandler((error, _request, reply) => {
    const { message, statusCode, code, errorValues, headers } = error as Error & { statusCode?: number; code?: string; errorValues?: Record<string, string | number>; headers?: Record<string, string> };
    // @fastify/send attaches Content-Range to its 416 response; keep it when
    // the global error handler serializes the error.
    const contentRange = headers?.['Content-Range'];
    if (typeof contentRange === 'string') reply.header('Content-Range', contentRange);
    reply.code(statusCode || 400).send({ error: message, ...(typeof code === 'string' && code ? { code } : {}), ...(errorValues && { errorValues }) });
  });
  const skillLibrary = new SkillLibrary();
  registerSkillRoutes(app, store, skillLibrary);
  registerMemoryRoutes(app, store, () => workspace.memory, refreshManuscript);
  registerAiReviewRoutes(app, store, manuscripts);
  registerThemeRoutes(app);
  const project = (param = 'id') => ({ config: { resource: { project: param } } }), task = { config: { resource: { task: 'id' } } };
  registerOverleafRoutes(app, overleaf, () => project(), request => isLocalRequest(request.headers, listener.port));
  if (options.connect) {
    options.connect.bindSettingsSources({
      store,
      getMemory: () => workspace.memory,
      skillLibrary,
      onServerPreferencesChanged: () => workspace.syncPreferenceRuntimes(),
    });
    await registerConnectRoutes(app, options.connect, options.csrf, () => listener.port);
  }
  if (options.lan) registerLanRoutes(app, options.lan, () => listener.port);
  // The local MCP endpoint. Outside connectors never reach it: they use
  // OAuth at the Edge, which forwards approved tool calls down the outbound
  // link below. Locally, POST /mcp is stateless JSON-RPC and recognizes only
  // true-loopback loopback_open (no token) and the one static bearer, both
  // bounded by the configured workspace roots. LAN and Connect forwards look
  // like loopback, so their markers exclude both paths; a static bearer from
  // the public internet is never honored here. Authorization is checked in
  // `onRequest`, before the body is parsed.
  const workspaceRoots = () => resolveWorkspaceRootIds(store.preference('mcp-workspace-roots'), store.projects());
  const edgeOrigin = () => store.preference<string>('mcp-edge-origin') || edgeDevice.identity()?.edgeOrigin || '';
  const edgeLink = new EdgeLink({
    identity: () => {
      const identity = edgeDevice.identity();
      if (!identity) return null;
      const origin = edgeOrigin();
      return origin && origin !== identity.edgeOrigin ? { ...identity, edgeOrigin: origin } : identity;
    },
    workspaceRootIds: () => workspaceRoots().ids,
    service: remoteMcp,
    version: options.version,
  });
  let edgeLinkKey = '';
  const syncEdgeLink = () => {
    const identity = edgeDevice.identity();
    const key = remoteMcpEnabled() && identity && edgeOrigin()
      ? `${edgeOrigin()}|${identity.workstationId}|${identity.deviceId}` : '';
    if (key === edgeLinkKey) return;
    const wasConnected = Boolean(edgeLinkKey);
    edgeLinkKey = key;
    if (key) edgeLink.restart();
    else {
      edgeLink.stop();
      if (wasConnected) remoteMcp.dropAll();
    }
  };
  app.addHook('onClose', async () => { edgeLink.stop(); remoteMcp.dropAll(); });
  syncEdgeLink();
  const mcpSessions = new WeakMap<object, RemoteSession>();
  app.post('/mcp', {
    config: { csrf: false },
    bodyLimit: 16 * 1024 * 1024,
    onRequest: async (request, reply) => {
      if (!remoteMcpEnabled()) return reply.code(403).send({ error: 'Remote MCP is turned off in Settings.' });
      const trueLocal = isLocalRequest(request.headers, listener.port)
        && !request.headers['x-papilot-lan-proxy'] && !isRemoteProxiedRequest(request);
      const token = /^Bearer\s+(.+)$/i.exec(String(request.headers.authorization || ''))?.[1];
      let session: RemoteSession | null = null;
      if (trueLocal && !token) {
        session = { id: 'loopback', label: 'Local (loopback_open)', projectIds: workspaceRoots().ids, createdAt: Date.now(), expiresAt: Date.now() + 3_600_000, lastUsedAt: null };
      } else if (trueLocal && token && authenticateStaticBearer(staticBearer, token)) {
        session = { id: 'static-bearer', label: 'Local (static bearer)', projectIds: workspaceRoots().ids, createdAt: Date.now(), expiresAt: Date.now() + 3_600_000, lastUsedAt: Date.now() };
      }
      if (!session) {
        reply.header('WWW-Authenticate', 'Bearer realm="papilot-local"');
        return reply.code(401).send({ error: 'This MCP endpoint is local only. Outside connectors connect through the Edge.' });
      }
      mcpSessions.set(request, session);
    },
  }, async (request, reply) => {
    const session = mcpSessions.get(request)!;
    let message: unknown = request.body;
    if (typeof request.body === 'string') {
      try { message = JSON.parse(request.body); } catch { return reply.code(400).send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error.' } }); }
    }
    const handled = await remoteMcp.handle(session, message);
    return reply.code(handled.status).send(handled.body);
  });
  app.get('/mcp', { config: { csrf: false } }, async (_request, reply) =>
    remoteMcpEnabled()
      ? reply.code(405).header('Allow', 'POST').send({ error: 'This MCP endpoint serves stateless JSON-RPC over POST.' })
      : reply.code(403).send({ error: 'Remote MCP is turned off in Settings.' }));
  // MCP settings: switches, workspace roots, Edge enrollment, connector
  // approval and the static bearer, managed only from this computer.
  // Approval here uses this computer's enrolled-device credential exactly
  // like the operator CLI (`connector approve`), which stays as an
  // alternative; the 6-digit code check happens at the Edge either way.
  const requireLocalMcpSettings = (request: { headers: Record<string, unknown> }) => {
    if (!isLocalRequest(request.headers as never, listener.port)
      || request.headers['x-papilot-lan-proxy']
      || isRemoteProxiedRequest(request as never)) {
      throw Object.assign(new Error('MCP settings are only available on this computer.'), { statusCode: 403 });
    }
  };
  const mcpSettingsState = () => {
    const identity = edgeDevice.identity();
    const roots = workspaceRoots();
    const origin = edgeOrigin();
    const link = edgeLink.status();
    const localMcpPort = listener.port;
    const localEndpoint = `http://127.0.0.1:${localMcpPort}/mcp`;
    return {
      localEndpoint,
      localMcpPort,
      configuredLocalMcpPort: listener.configuredPort ?? null,
      localMcpPortConflict: listener.portConflict ?? null,
      localEnabled: localMcpEnabled(),
      remoteEnabled: remoteMcpEnabled(),
      projects: store.projects().map(project => ({ id: project.id, name: project.name })),
      workspaceRootIds: roots.ids,
      workspaceAllPapers: roots.allPapers,
      workspaceRootsError: roots.error,
      edge: {
        origin,
        deviceId: identity?.deviceId ?? null,
        workstationId: identity?.workstationId ?? null,
        enrolled: identity !== null,
        linkConnected: link.connected,
        linkError: link.lastError,
      },
      toolHealth: remoteMcp.health(),
      staticBearer: staticBearerStatus(staticBearer),
      endpoints: [localEndpoint, ...(origin ? [`${origin}/mcp`] : [])],
    };
  };
  app.get('/api/mcp-settings', request => { requireLocalMcpSettings(request); return mcpSettingsState(); });
  app.post('/api/mcp-settings', (request, reply) => {
    requireLocalMcpSettings(request);
    const body = (request.body || {}) as Record<string, unknown>;
    for (const [key, preference] of [['localEnabled', 'mcp-local-enabled'], ['remoteEnabled', 'mcp-remote-enabled']] as const) {
      if (body[key] === undefined) continue;
      if (typeof body[key] !== 'boolean') return reply.code(400).send({ error: `Send ${key} as true or false.` });
      store.savePreference(preference, body[key]);
    }
    if (body.edgeOrigin !== undefined) {
      if (typeof body.edgeOrigin !== 'string') return reply.code(400).send({ error: 'Send edgeOrigin as a string.' });
      try {
        store.savePreference('mcp-edge-origin', body.edgeOrigin.trim() ? normalizeEdgeOrigin(body.edgeOrigin) : '');
      } catch (error) {
        return reply.code(400).send({ error: error instanceof Error ? error.message : String(error) });
      }
    }
    if (body.workspaceAllPapers !== undefined || body.workspaceRootIds !== undefined) {
      if (body.workspaceAllPapers !== undefined && typeof body.workspaceAllPapers !== 'boolean') {
        return reply.code(400).send({ error: 'Send workspaceAllPapers as true or false.' });
      }
      if (body.workspaceRootIds !== undefined
        && (!Array.isArray(body.workspaceRootIds) || body.workspaceRootIds.some(id => typeof id !== 'string'))) {
        return reply.code(400).send({ error: 'Send workspaceRootIds as an array of paper project IDs.' });
      }
      // All papers is the default; only an explicit subset restricts the
      // session. An empty selection with no all-papers flag also means all.
      const allPapers = body.workspaceAllPapers === true
        || (body.workspaceAllPapers === undefined
          && Array.isArray(body.workspaceRootIds) && body.workspaceRootIds.length === 0);
      if (allPapers) {
        store.savePreference('mcp-workspace-roots', { all: true });
      } else {
        const ids = Array.isArray(body.workspaceRootIds) ? body.workspaceRootIds : [];
        const resolved = resolveWorkspaceRootIds({ all: false, ids }, store.projects());
        if (resolved.error) return reply.code(400).send({ error: resolved.error });
        store.savePreference('mcp-workspace-roots', { all: false, ids: resolved.ids });
      }
    }
    if (body.remoteEnabled === false) remoteMcp.dropAll();
    syncEdgeLink();
    return mcpSettingsState();
  });
  app.post('/api/mcp-settings/static-bearer/rotate', (request, reply) => {
    requireLocalMcpSettings(request);
    const body = (request.body || {}) as Record<string, unknown>;
    let expiresAt: number | undefined;
    if (body.expiresAt !== undefined) {
      if (typeof body.expiresAt !== 'number' || !Number.isFinite(body.expiresAt) || body.expiresAt <= Date.now()) {
        return reply.code(400).send({ error: 'Send expiresAt as a finite future epoch-millisecond time, or omit it for the default 30-day expiry.' });
      }
      expiresAt = body.expiresAt;
    }
    const secret = staticBearer.rotate(expiresAt);
    remoteMcp.dropSession('static-bearer');
    return { ...mcpSettingsState(), staticBearerSecret: secret };
  });
  app.post('/api/mcp-settings/edge/reconnect', request => {
    requireLocalMcpSettings(request);
    syncEdgeLink();
    const identity = edgeDevice.identity();
    if (identity && remoteMcpEnabled() && edgeOrigin()) edgeLink.restart();
    return mcpSettingsState();
  });
  app.post('/api/mcp-settings/static-bearer/revoke', request => {
    requireLocalMcpSettings(request);
    staticBearer.revoke();
    remoteMcp.dropSession('static-bearer');
    return mcpSettingsState();
  });
  app.post('/api/mcp-settings/device/enroll', async (request, reply) => {
    requireLocalMcpSettings(request);
    const body = (request.body || {}) as Record<string, unknown>;
    const code = typeof body.code === 'string' ? body.code : '';
    const name = typeof body.name === 'string' && body.name.trim() ? body.name.trim().slice(0, 128) : undefined;
    try {
      const identity = typeof body.pairingAddress === 'string' && body.pairingAddress
        ? await edgeDevice.enrollWithPairingAddress(body.pairingAddress, code, name)
        : await edgeDevice.enrollWithPairing(
          typeof body.edgeOrigin === 'string' ? body.edgeOrigin : '',
          typeof body.pairingId === 'string' ? body.pairingId : '', code, name);
      store.savePreference('mcp-edge-origin', identity.edgeOrigin);
      syncEdgeLink();
      return mcpSettingsState();
    } catch (error) {
      return reply.code(400).send({ error: error instanceof Error ? error.message : String(error) });
    }
  });
  app.post('/api/mcp-settings/device/pairing', async (request, reply) => {
    requireLocalMcpSettings(request);
    try {
      const pairing = await edgeDevice.createPairing();
      return { pairingId: pairing.pairingId, code: pairing.code, expiresAt: pairing.expiresAt, pairingAddress: pairing.pairingAddress };
    } catch (error) {
      return reply.code(400).send({ error: error instanceof Error ? error.message : String(error) });
    }
  });
  // Pending connector approvals, for approval inside Settings. The Edge
  // inventory already strips code/resume hashes; forward only the fields
  // the page shows.
  app.get('/api/mcp-settings/connectors', async (request, reply) => {
    requireLocalMcpSettings(request);
    if (!edgeDevice.identity()) return { enrolled: false, pending: [], connectors: [] };
    try {
      const inventory = await edgeDevice.connectorList() as {
        pending?: Record<string, unknown>[]; connectors?: Record<string, unknown>[];
      };
      const pending = (inventory.pending ?? []).map(row => ({
        requestId: String(row.request_id ?? ''),
        clientName: typeof row.client_name === 'string' ? row.client_name : null,
        status: String(row.status ?? 'pending'),
        createdAt: Number(row.created_at_ms ?? 0),
        expiresAt: Number(row.expires_at_ms ?? 0),
      })).filter(row => row.requestId);
      const connectors = (inventory.connectors ?? []).map(row => ({
        connectorId: String(row.connector_id ?? ''),
        clientName: typeof row.client_name === 'string' ? row.client_name : (typeof row.name === 'string' ? row.name : null),
        status: String(row.status ?? ''),
        approvedAt: Number(row.approved_at_ms ?? 0),
      })).filter(row => row.connectorId);
      return { enrolled: true, pending, connectors };
    } catch (error) {
      return reply.code(502).send({ error: error instanceof Error ? error.message : String(error) });
    }
  });
  const connectorRequestId = (body: Record<string, unknown>) =>
    typeof body.requestId === 'string' && /^[A-Za-z0-9_-]{1,256}$/.test(body.requestId) ? body.requestId : null;
  app.post('/api/mcp-settings/connectors/approve', async (request, reply) => {
    requireLocalMcpSettings(request);
    const body = (request.body || {}) as Record<string, unknown>;
    const requestId = connectorRequestId(body);
    const code = typeof body.code === 'string' ? body.code : '';
    if (!requestId) return reply.code(400).send({ error: 'Send requestId of the pending connector request.' });
    if (!/^\d{6}$/.test(code)) return reply.code(400).send({ error: 'The code is 6 digits.' });
    try {
      await edgeDevice.connectorApprove(requestId, code);
      return { ok: true };
    } catch (error) {
      return reply.code(400).send({ error: error instanceof Error ? error.message : String(error) });
    }
  });
  app.post('/api/mcp-settings/connectors/cancel', async (request, reply) => {
    requireLocalMcpSettings(request);
    const requestId = connectorRequestId((request.body || {}) as Record<string, unknown>);
    if (!requestId) return reply.code(400).send({ error: 'Send requestId of the pending connector request.' });
    try {
      await edgeDevice.connectorCancel(requestId);
      return { ok: true };
    } catch (error) {
      return reply.code(400).send({ error: error instanceof Error ? error.message : String(error) });
    }
  });
  app.register(async uploads => {
    uploads.addContentTypeParser('application/octet-stream', (_request, payload, done) => done(null, payload));
    uploads.post<{ Params: { id: string } }>('/api/projects/:id/attachments', project(), async (request, reply) => {
      if (!request.body || typeof (request.body as NodeJS.ReadableStream).pipe !== 'function') throw new Error('Upload a file as binary data.');
      const header = request.headers['x-papilot-filename'];
      if (typeof header !== 'string') throw new Error('Choose a file with a valid name.');
      let name: string;
      try { name = decodeURIComponent(header); } catch { throw new Error('Choose a file with a valid name.'); }
      const controller = new AbortController();
      const aborted = () => controller.abort();
      const closed = () => { if (!reply.raw.writableFinished) aborted(); };
      request.raw.on('aborted', aborted);
      reply.raw.on('close', closed);
      if (request.raw.aborted || request.raw.destroyed || (reply.raw.destroyed && !reply.raw.writableFinished)) aborted();
      try { return await workspace.attachments.uploadStream(request.params.id, name, request.body as NodeJS.ReadableStream, controller.signal); }
      finally { request.raw.off('aborted', aborted); reply.raw.off('close', closed); }
    });
  });
  app.get<{ Params: { id: string; attachment: string } }>('/api/projects/:id/attachments/:attachment', project(), (request, reply) => {
    const file = workspace.attachments.get(request.params.id, request.params.attachment);
    const disposition = file.mime.startsWith('image/') ? 'inline' : 'attachment';
    return reply.type(file.mime).header('Content-Disposition', `${disposition}; filename="attachment"; filename*=UTF-8''${encodeURIComponent(file.name).replace(/'/g, '%27')}`)
      .header('Content-Security-Policy', "default-src 'none'; sandbox").send(fs.createReadStream(workspace.attachments.path(file)));
  });
  app.post<{ Params: { id: string; attachment: string } }>('/api/projects/:id/attachments/:attachment/discard', project(), request => {
    workspace.attachments.discard(request.params.id, request.params.attachment);
    return { ok: true };
  });
  // A note carries two anchors, one per reading mode: source lines for HTML
  // and a page box for the PDF. Whichever mode made the note, the other
  // anchor is completed afterwards, off the request that saved it: an HTML
  // note's lines are placed on the latest PDF build, and a PDF note whose
  // source SyncTeX could not name is searched for by its quote. A note that
  // cannot be completed keeps what it has, with its precision lowered to
  // `quote` (a bibliography, generated or section anchor keeps its kind);
  // it is never dropped, and completing it never overwrites an edit, a
  // deletion or a task submission that happened meanwhile.
  const isFakeRect = (rect: Annotation['rect']) => rect[0] === 0 && rect[1] === 0 && rect[2] === 1 && rect[3] === 0.001;
  const keepsPrecision = (precision?: AnchorPrecision) =>
    precision === 'bib' || precision === 'generated' || precision === 'section';
  // A selection or sticky point carries a textSpan; whole-passage and
  // region marks carry none and keep their element box on the PDF. A
  // sticky point's quote names the words around the tap with ‸ where it
  // fell, so its marked word is recovered from beside the marker: the
  // span's length tells a word the caret split in two from the word
  // before or after a boundary caret.
  const narrowWords = (note: Annotation): string | null => {
    if (!note.textSpan) return null;
    if (note.kind !== 'point') return note.quote.trim() || null;
    const at = note.quote.indexOf('‸');
    if (at < 0) return null;
    const headWord = /([\p{L}\p{N}]+)\s*$/u.exec(note.quote.slice(0, at))?.[1] ?? '';
    const tailWord = /^\s*([\p{L}\p{N}]+)/u.exec(note.quote.slice(at + 1))?.[1] ?? '';
    const length = note.textSpan.end - note.textSpan.start;
    return [headWord + tailWord, tailWord, headWord].find(word => word.length === length)
      || tailWord || headWord || null;
  };
  // A bibliography note whose entry was not found in any .bib file is
  // lowered to `quote`, but its quote still names the printed entry
  // (`[1] Author, Title. Cited by: §12.1.`), so it is placed with the
  // bibliography, never on the passage its anchor was borrowed from.
  const bibQuote = (note: Annotation) =>
    note.anchorPrecision === 'bib' || /\.bib$/i.test(note.source?.file ?? '')
    || (note.anchorPrecision === 'quote' && /^\s*(?:\[@[^\]]+\]|\[\d+\])/.test(note.quote) && /\bCited by:/i.test(note.quote));
  type PaperBuild = NonNullable<ReturnType<typeof manuscripts.paperBuild>>;
  const buildInput = (build: PaperBuild, file: string) => {
    const relative = path.posix.relative(build.sourceDir || '.', file.split(path.sep).join('/'));
    const input = relative && relative !== '..' && !relative.startsWith('../') ? path.join(build.root, relative) : '';
    return input && fs.existsSync(input) ? input : '';
  };
  // A .bib line prints nothing SyncTeX can name. The bibliography command
  // names the References pages instead — its boxes span all of them — so
  // the entry's quote fragments are searched page by page over that span
  // and the hit is the entry itself. Nothing found falls back to a band
  // across the middle of the first References page, still with the
  // bibliography rather than on whatever passage the HTML anchor was
  // borrowed from.
  async function placeBibOnPdf(build: PaperBuild, root: string | undefined, note: Annotation) {
    const command = root ? await findBibliographyCommand(root).catch(() => null) : null;
    if (!command) return null;
    const input = buildInput(build, command.file);
    if (!input) return null;
    return manuscripts.placePassage({
      pdf: build.pdf, input, lines: [command.lines[0]], near: note.page || 0,
      fragments: bibQuoteFragments(note.quote), root: build.root, cwd: build.cwd,
    }).catch(() => null);
  }
  async function placeNoteOnPdf(projectId: string, note: Annotation, document?: string, root?: string, bib = false): Promise<boolean> {
    const bibNote = bib || bibQuote(note);
    if (!note.source && !bibNote) return false;
    // A bibliography note's borrowed anchor is replaced by its .bib entry
    // before it is placed; an entry found nowhere keeps the borrowed
    // anchor at `quote` precision.
    let source = note.source, precision = note.anchorPrecision;
    if (bibNote && root && !/\.bib$/i.test(source?.file ?? '')) {
      const found = await findBibEntrySource(root, note.quote).catch(() => null);
      if (found) { source = found; precision = 'bib'; }
      else if (precision === 'bib') precision = 'quote';
    }
    const build = manuscripts.paperBuild(projectId, note.document ?? document);
    // A word selection is narrowed to its printed words; a bibliography
    // note keeps its own entry search, and a whole passage or region
    // keeps the element box SyncTeX names.
    const words = bibNote ? null : narrowWords(note);
    let place: { page: number; rect: Annotation['rect']; rects?: Annotation['rect'][]; narrowed?: boolean } | null = null;
    if (build?.pdf.endsWith('.pdf')) {
      if (bibNote) place = await placeBibOnPdf(build, root, note).catch(() => null);
      else if (source) {
        const input = buildInput(build, source.file);
        if (input) {
          // A long passage asks SyncTeX about a sample of its lines.
          const [from, to] = source.lines, count = Math.max(1, to - from + 1), asked = Math.min(count, 6);
          const lines = [...new Set(Array.from({ length: asked }, (_, index) =>
            from + Math.round(index * (count - 1) / Math.max(1, asked - 1))))];
          place = await manuscripts.placePassage({
            pdf: build.pdf, input, lines, near: note.page || 0,
            ...(words
              ? { narrow: { quote: words, before: note.textSpan?.before, after: note.textSpan?.after } }
              : note.quote ? { quote: note.quote } : {}),
            root: build.root, cwd: build.cwd,
          }).catch(() => null);
        }
      }
    }
    const current = store.findAnnotation(projectId, note.id);
    if (!current || current.deletedAt !== undefined || current.taskId || current.key !== note.key
      || current.source?.file !== note.source?.file
      || current.source?.lines[0] !== note.source?.lines[0] || current.source?.lines[1] !== note.source?.lines[1]) return false;
    if (place) {
      store.saveAnnotation({
        ...current, ...(build?.key ? { key: build.key } : {}), ...(source ? { source } : {}),
        page: place.page, rect: place.rect, rects: place.rects?.length ? place.rects : [place.rect],
        // Words the PDF text could not narrow to keep the passage box at
        // quote precision: the mark is approximate, the quote names it.
        anchorPrecision: bibNote ? precision ?? 'bib'
          : keepsPrecision(current.anchorPrecision) ? current.anchorPrecision
          : words && !place.narrowed ? 'quote' : 'exact',
      });
      return true;
    }
    // Unplaced: the .bib source found above is still saved, so the agent
    // is sent to the entry even while the PDF mark waits for a build.
    const degraded: AnchorPrecision = bibNote ? precision ?? 'bib'
      : keepsPrecision(current.anchorPrecision) ? current.anchorPrecision! : 'quote';
    const sourceChanged = Boolean(source) && (source!.file !== current.source?.file
      || source!.lines[0] !== current.source?.lines[0] || source!.lines[1] !== current.source?.lines[1]
      || source!.excerpt !== current.source?.excerpt);
    if (current.anchorPrecision !== degraded || sourceChanged)
      store.saveAnnotation({ ...current, ...(source ? { source } : {}), anchorPrecision: degraded });
    return false;
  }
  async function fillNoteSourceByQuote(projectId: string, root: string, note: Annotation): Promise<boolean> {
    const bib = note.anchorPrecision === 'bib';
    const found = note.quote
      ? await (bib ? findBibEntrySource(root, note.quote) : findQuoteSource(root, note.quote)).catch(() => null)
      : null;
    const current = store.findAnnotation(projectId, note.id);
    if (!current || current.deletedAt !== undefined || current.taskId || current.key !== note.key || current.source) return false;
    if (!found && current.anchorPrecision === 'quote') return false;
    store.saveAnnotation({ ...current, ...(found ? { source: found } : {}), anchorPrecision: bib && found ? 'bib' : 'quote' });
    return Boolean(found);
  }
  // Notes from before the modes shared anchors are completed when the
  // manuscript is polled, a few at a time and never twice at once; one that
  // still cannot be completed waits a minute before the next attempt, so a
  // poll never turns into a search of the whole paper.
  const backfilling = new Set<string>(), backfillTried = new Map<string, number>();
  function backfillAnchors(projectId: string, root: string, notes: Annotation[], document?: string) {
    let started = 0;
    for (const note of notes) {
      if (started >= 20) break;
      const missingSource = !note.source;
      const fakePlace = Boolean(note.source) && note.page === 0 && isFakeRect(note.rect);
      // A bibliography note saved before its entry was looked up still
      // points at the passage its HTML anchor was borrowed from, on the
      // PDF as well as in the source; it is completed like an unplaced
      // note even though both anchors look filled.
      const bibMisplaced = note.anchorPrecision === 'bib' && Boolean(note.source) && !/\.bib$/i.test(note.source!.file);
      if (!missingSource && !fakePlace && !bibMisplaced) continue;
      if (backfilling.has(note.id)) continue;
      const tried = backfillTried.get(note.id);
      if (tried && Date.now() - tried < 60_000) continue;
      backfilling.add(note.id);
      started++;
      void (async () => {
        let completed = false;
        try {
          if (missingSource) {
            const located = await manuscripts.locate(projectId, note.key, note.page, note.rect, note.rects ?? [], note.quote)
              .catch(() => null);
            if (located?.source) {
              const current = store.findAnnotation(projectId, note.id);
              if (current && current.deletedAt === undefined && !current.taskId && current.key === note.key && !current.source) {
                store.saveAnnotation({
                  ...current, quote: located.quote || current.quote, source: located.source,
                  anchorPrecision: current.anchorPrecision ?? 'exact',
                });
                completed = true;
              }
            } else completed = await fillNoteSourceByQuote(projectId, root, note);
          } else completed = await placeNoteOnPdf(projectId, note, document, root);
        } catch { /* The next poll tries again after the wait. */ }
        finally {
          backfilling.delete(note.id);
          if (completed) backfillTried.delete(note.id);
          else {
            if (backfillTried.size > 1000) backfillTried.clear();
            backfillTried.set(note.id, Date.now());
          }
        }
      })();
    }
  }
  // The manuscript's own notes: on the PDF of the root document it compiles,
  // not sent to a task, and not an AI review's suggestions.
  // A note on another document waits for it while the paper can compile it
  // again, as the file menu offers it: a root document, or one compiled
  // before, even while it lacks \documentclass of its own. One on a main file
  // since renamed or removed moves to the current document.
  async function paperNoteScope(id: string, session = id) {
    const root = store.project(id).path, document = await manuscripts.document(session, root);
    const inDocument = await noteDocumentFilter(root, document);
    const fallback = session === id ? document : await manuscripts.document(id, root);
    return { document, includes: (note: Annotation) => !isTaskReviewNote(note) && inDocument(note)
      && (session === id || note.document === document || document === fallback) };
  }
  async function paperNotes(id: string) {
    const scope = await paperNoteScope(id);
    return store.annotations(id).filter(note => !note.taskId && scope.includes(note));
  }
  async function requestedDocument(request: { params: { id: string }; query: unknown }) {
    const document = (request.query as { document?: unknown })?.document;
    return document === undefined ? undefined : checkDocument(store.project(request.params.id).path, document);
  }
  async function requestedSession(request: { params: { id: string }; query: unknown }) {
    return manuscripts.session(request.params.id, await requestedDocument(request));
  }
  async function manuscript(id: string, rebuild = false, document?: string) {
    await options.prepareDemo?.();
    const root = store.project(id).path, session = manuscripts.session(id, document);
    const state = await manuscripts.state(session, root, rebuild);
    // Background precompilation follows the paper-open and poll path: a
    // changed source fingerprint schedules the current mode, then PDF
    // comparison, then HTML reading/comparison after the paper is idle.
    precompiler.observe(id, state.build?.tree, state.build?.status, state.build?.document ?? document);
    const scopeDocument = await paperNoteScope(id, session), { includes } = scopeDocument;
    const paperNote = (note: Annotation) => !note.taskId && includes(note);
    const notes = store.annotations(id).filter(paperNote);
    const placed = await manuscripts.reanchor(session, root, notes).catch(() => notes);
    for (let index = 0; index < notes.length; index++) {
      const next = placed[index], previous = notes[index];
      if (next.key === previous.key || next.key !== state.build.key) continue;
      const current = store.annotation(id, previous.id);
      // A comment edit, deletion, or task submission may have happened while
      // PDF positions were being checked. Never restore or overwrite that work.
      if (current.deletedAt !== undefined || current.taskId || workspace.annotationSending(current.id) || current.key !== previous.key) continue;
      const document = manuscripts.documentOf(id, next.key);
      store.saveAnnotation({ ...current, ...(document ? { document } : {}), key: next.key, page: next.page, rect: next.rect, rects: next.rects, source: next.source });
    }
    const annotations = store.annotations(id).filter(paperNote);
    // Older notes missing one of their two anchors are completed behind
    // this response; the saved note arrives on the next poll.
    backfillAnchors(id, root, annotations, scopeDocument.document);
    // A cold section lookup must not hold up notes or their source locations.
    // Ready assignments return immediately; pending ones arrive on the next poll.
    const scope = state.build.key ? await Promise.race([
      manuscripts.noteSections(session, state.build.key, annotations).catch(() => null),
      new Promise<null>(resolve => setImmediate(resolve, null)),
    ]) : null;
    const inFlightTask = (note: Annotation) => {
      const task = note.taskId ? store.findTask(note.taskId) : undefined;
      return task?.projectId === id && task.status !== 'deleting' && !taskFinished(task) ? task : undefined;
    };
    const sent = store.annotations(id).filter(note => includes(note) && inFlightTask(note));
    // Reuse confirmed placements, without rewriting the task's source snapshot.
    // Recheck after the lookup: delivery or deletion may have finished meanwhile.
    const positions = await manuscripts.reanchor(session, root, sent).catch(() => sent);
    const inFlightMarks: InFlightMark[] = positions.flatMap(note => {
      const current = store.annotation(id, note.id), task = inFlightTask(current);
      return current.deletedAt === undefined && task && current.taskId === note.taskId
        ? [{ note, taskId: task.id, title: task.title, status: task.status, ...(task.status === 'building' && task.review?.ready ? { ready: true as const } : {}) }] : [];
    });
    return { ...state, document: scopeDocument.document, annotations, inFlightMarks, ...(scope ? { noteSections: scope.sections, unplacedSectionNotes: scope.unplaced, ...(scope.pageLayouts && Object.keys(scope.pageLayouts).length ? { notePageLayouts: scope.pageLayouts } : {}) } : {}) };
  }

  app.get<{ Querystring: { busy?: string } }>('/api/health', request => {
    const includeBusy = request.query?.busy === '1' || request.query?.busy === 'true';
    const status = includeBusy ? workspace.busyStatus() : null;
    const updating = Boolean(options.updates && ['installing', 'waiting', 'restarting'].includes(options.updates.snapshot().phase));
    return {
      ok: true,
      name: 'Papilot',
      version: options.version,
      ...(options.desktopInstance ? { desktopInstance: options.desktopInstance } : {}),
      ...(options.updateInstance ? { updateInstance: options.updateInstance } : {}),
      ...(status ? { busy: { computing: status.computing || manuscripts.busyForUpdate || changes.busyForUpdate || serialGit.busy || updating, waitingForUser: status.waitingForUser } } : {}),
    };
  });
  const gitInstaller = options.gitInstaller ?? new ManagedGitInstaller(DATA);
  const gitInstallStatus = () => (gitInstaller.status ? gitInstaller.status() : {
    supported: gitInstaller.supported,
    installing: gitInstaller.installing,
    progress: gitInstaller.progress ?? null,
  });
  const readRequirements = async () => {
    const [report, inspected] = await Promise.all([
      (options.systemRequirements || systemRequirements)(),
      gitInstaller.inspect ? gitInstaller.inspect() : Promise.resolve(null),
    ]);
    const status = gitInstallStatus();
    return {
      ...report,
      gitInstall: {
        ...report.gitInstall,
        supported: status.supported,
        ...(inspected || {}),
        installing: status.installing,
        ...(status.progress ? { progress: status.progress } : {}),
      },
    };
  };
  app.get('/api/runtime/requirements', () => readRequirements());
  app.get('/api/runtime/git/status', () => gitInstallStatus());
  app.post('/api/runtime/git/install', async (request, reply) => {
    if (!isLocalRequest(request.headers, listener.port)) {
      return reply.code(403).send({ error: 'Git can only be installed from this computer.' });
    }
    const force = Boolean((request.body as { force?: unknown } | null)?.force);
    try {
      const result: ManagedGitInstallResult = await gitInstaller.install({ force });
      clearSystemRequirementsCache();
      return { ...result, requirements: await readRequirements() };
    } catch (error) {
      if ((error as { code?: string } | null)?.code === 'GIT_DOWNLOAD_CANCELED') {
        return reply.code(409).send({ error: 'Git download was canceled.', code: 'GIT_DOWNLOAD_CANCELED' });
      }
      throw error;
    }
  });
  app.post('/api/runtime/git/source', async (request, reply) => {
    if (!isLocalRequest(request.headers, listener.port)) {
      return reply.code(403).send({ error: 'Git can only be installed from this computer.' });
    }
    const source = (request.body as { source?: unknown } | null)?.source;
    if (source !== 'system' && source !== 'managed') {
      return reply.code(400).send({ error: 'Choose system or managed Git.' });
    }
    if (!gitInstaller.switchSource) {
      return reply.code(400).send({ error: 'Switching Git is not supported on this host.' });
    }
    const result = await gitInstaller.switchSource(source);
    clearSystemRequirementsCache();
    return { ...result, requirements: await readRequirements() };
  });
  app.post('/api/runtime/git/cancel', async (request, reply) => {
    if (!isLocalRequest(request.headers, listener.port)) {
      return reply.code(403).send({ error: 'Git can only be installed from this computer.' });
    }
    return { ok: true, canceled: Boolean(gitInstaller.cancel?.()) };
  });
  app.post('/api/runtime/git/remove', async (request, reply) => {
    if (!isLocalRequest(request.headers, listener.port)) {
      return reply.code(403).send({ error: 'Git can only be installed from this computer.' });
    }
    if (!gitInstaller.remove) {
      return reply.code(400).send({ error: 'Removing lightweight Git is not supported on this host.' });
    }
    const result = await gitInstaller.remove();
    clearSystemRequirementsCache();
    return { ...result, requirements: await readRequirements() };
  });
  // Detection starts host processes. All tabs and personal remote connections
  // share one budget and one in-flight probe; polling other routes is unaffected.
  await app.register(async latex => {
    await latex.register(rateLimit, { max: 5, timeWindow: 10000, keyGenerator: request => request.routeOptions.url || 'latex-installation' });
    let probe: ReturnType<typeof detectLatex> | undefined;
    latex.get('/api/runtime/latex', () => {
      probe ??= (options.latexInstallation || detectLatex)().finally(() => { probe = undefined; });
      return probe;
    });
    let typstProbe: ReturnType<typeof detectTypst> | undefined;
    latex.get('/api/runtime/typst', () => {
      typstProbe ??= (options.typstInstallation || detectTypst)().finally(() => { typstProbe = undefined; });
      return typstProbe;
    });
    // The experimental PhiTeX compiler, for every paper on this host.
    let phitex: ReturnType<typeof detectPhitex> | undefined;
    const compiler = async () => ({ compiler: readCompiler(), phitex: await (phitex ??= (options.phitexVersion || detectPhitex)().finally(() => { phitex = undefined; })) });
    latex.get('/api/runtime/compiler', compiler);
    latex.post('/api/runtime/compiler', request => {
      const choice = (request.body as { compiler?: unknown } | null)?.compiler;
      if (choice !== 'latexmk' && choice !== 'phitex') throw new Error('Choose latexmk or PhiTeX.');
      writeCompiler(choice);
      return compiler();
    });
    // The preview mode of this installation: Standard, Fast Preview or Adaptive.
    latex.get('/api/runtime/preview-mode', () => manuscripts.previewModeState());
    latex.post<{ Body?: { mode?: unknown; projectId?: unknown } }>('/api/runtime/preview-mode', async request => {
      const body = (request.body || {}) as { mode?: unknown; projectId?: unknown };
      const mode = body.mode, projectId = typeof body.projectId === 'string' && body.projectId ? body.projectId : undefined;
      if (!isPreviewMode(mode)) throw Object.assign(new Error('Choose Standard, Fast Preview or Adaptive.'), { statusCode: 400 });
      let root: string | undefined;
      if (projectId !== undefined) {
        try { root = store.project(projectId).path; } catch { root = undefined; }
      }
      return manuscripts.setPreviewMode(mode, projectId, root);
    });
  });
  // Geometry-only client diagnostics for debugging a cropped phone reader,
  // off unless PAPILOT_CLIENT_DIAGNOSTICS=1 (see client-diagnostics.ts).
  // The state snapshot carries the flag so the reader only reports then.
  const clientDiagnostics = options.clientDiagnostics ?? clientDiagnosticsEnabled();
  if (clientDiagnostics) {
    registerClientDiagnostics(app, {
      file: path.join(DATA, 'client-diagnostics.log'),
      local: request => isLocalRequest(request.headers, listener.port, request.raw.socket.remoteAddress),
    });
  }
  app.post('/api/diagnostics', request => {
    const projectId = (request.body as { projectId?: unknown } | null)?.projectId;
    if (projectId !== undefined && (typeof projectId !== 'string' || !projectId || projectId.length > 64)) throw new Error('Select a valid paper to check.');
    const repo = projectId ? store.project(projectId).path : undefined;
    return diagnostics.check(repo, listener.port);
  });
  app.get<{ Querystring: { tz?: string; projectId?: string; range?: string } }>('/api/activity', request => {
    const { tz, projectId, range } = request.query || {};
    if (projectId !== undefined && (typeof projectId !== 'string' || projectId.length > 64)) throw new Error('Select a valid paper to check.');
    return buildActivityReport(store, { tz, projectId, range });
  });
  if (options.updates) {
    const updates = options.updates;
    // Only requests originating on this host may stage or launch a local desktop installer.
    const local = (request: { headers: Record<string, any> }) => isLocalRequest(request.headers, listener.port);
    app.get('/api/updates', request => updates.snapshot(local(request)));
    app.post('/api/updates/check', request => updates.check(local(request)));
    app.post('/api/updates/channel', request => updates.setChannel((request.body as any)?.channel, local(request)));
    app.post('/api/updates/install', request => updates.install((request.body as any)?.version, local(request)));
    app.post('/api/updates/cancel', request => updates.cancel(local(request)));
  }
  app.get('/api/task-center', () => {
    manuscripts.reconcileTasks();
    return taskCenter.snapshot();
  });
  app.post<{ Params: { id: string } }>('/api/task-center/:id/dismiss', request => ({ dismissed: taskCenter.dismiss(request.params.id), ...taskCenter.snapshot() }));
  app.post('/api/task-center/clear-failed', () => ({ cleared: taskCenter.clearFailed(), ...taskCenter.snapshot() }));
  app.get('/api/state', async (request, reply) => {
    await options.prepareDemo?.();
    // Check the backend environment (Linux when using WSL), again on each poll
    // so installing Git unlocks version management without a page reload.
    const host = resolveHostChrome(options.hostChrome, request.headers, request.raw.socket.remoteAddress);
    const connectState = options.connect && !host ? {
      ...options.connect.status(),
      remote: isConnectTunnelRequest(request.headers, request.raw.socket.remoteAddress, options.connect.tunnelHostname()),
    } : undefined;
    const body = JSON.stringify({
      ...workspace.snapshot(),
      inputHistory: inputHistory.entries(),
      ...(options.singlePaper ? { singlePaper: true as const } : {}),
      ...(clientDiagnostics ? { clientDiagnostics: true as const } : {}),
      ...(host ? { host } : {}),
      ...(connectState ? { connect: connectState } : {}),
      gitAvailable: Boolean(findExecutable('git')),
      browserBridge: isDesktopBrowserAvailable(),
      overleaf: overleaf.state(),
      previewMode: manuscripts.previewModeValue(),
      precompileBackground: precompileEnabled(),
      csrf: options.csrf,
    });
    // The app polls every second or two and most polls find nothing new: those
    // get an empty 304 instead of every task again to download and parse.
    const tag = `"${createHash('sha1').update(body).digest('base64url')}"`;
    reply.header('ETag', tag);
    if (request.headers['if-none-match']?.replace(/^W\//, '') === tag) return reply.code(304).send();
    return reply.type('application/json; charset=utf-8').send(body);
  });
  // Quick notes for the magic pen. None saved means the presets.
  app.get('/api/quick-notes', () => ({ quickNotes: store.preference<QuickNote[]>('quick-notes') || null }));
  app.post('/api/quick-notes', (request, reply) => {
    const body = (request.body as Record<string, unknown> | undefined) || {};
    const value = body.quickNotes;
    let quickNotes = value === null ? undefined : readQuickNotes(value);
    if (Object.prototype.hasOwnProperty.call(body, 'baseQuickNotes')) {
      const base = body.baseQuickNotes === null ? undefined : readQuickNotes(body.baseQuickNotes);
      const storedCurrent = store.preference<QuickNote[]>('quick-notes');
      const current = storedCurrent ? (validateQuickNotes(storedCurrent) ?? storedCurrent) : undefined;
      if (JSON.stringify(current ?? null) !== JSON.stringify(base ?? null)) {
        const merged = mergeConcurrentQuickNotes(base, quickNotes, current);
        if (!merged.ok) return reply.code(409).send({ error: merged.error });
        quickNotes = merged.value;
      }
    }
    store.savePreference('quick-notes', quickNotes);
    return { quickNotes: quickNotes || null };
  });
  app.get('/api/collaboration', () => workspace.collaborationSettings());
  app.post('/api/collaboration', (request, reply) => {
    const { enabled, router, judge, routes, racers, lanes, reset } = (request.body as any) || {};
    if (enabled === undefined && router === undefined && judge === undefined && routes === undefined && racers === undefined && lanes === undefined && reset !== true) {
      return reply.code(400).send({ error: 'Send collaboration settings to update.' });
    }
    if (enabled !== undefined && typeof enabled !== 'boolean') return reply.code(400).send({ error: 'Send enabled as true or false.' });
    if (router !== undefined && router !== null && !validRoute(router)) return reply.code(400).send({ error: 'Choose a valid router model.' });
    if (judge !== undefined && judge !== null && !validRoute(judge)) return reply.code(400).send({ error: 'Choose a valid judge model.' });
    if (routes !== undefined && !validRoutes(routes)) return reply.code(400).send({ error: 'Choose a supported worker for each collaboration role.' });
    if (racers !== undefined && !validRacers(racers)) return reply.code(400).send({ error: 'Choose up to four supported models for the race pool.' });
    if (lanes !== undefined && !validLanes(lanes)) return reply.code(400).send({ error: 'Configure valid task lanes with up to four models each.' });
    const checkReadOnly = (slot: string, route: CollaborationRoute | null | undefined) => {
      if (route && !workspace.supportsReadOnlyAgent(route.agent)) return `${AGENT_NAMES[route.agent]} does not support read-only ${slot} tasks. Choose another agent.`;
      return null;
    };
    const roError = checkReadOnly('routing', router) || checkReadOnly('judging', judge);
    if (roError) return reply.code(400).send({ error: roError });
    if (reset === true) workspace.resetCollaborationConfig();
    if (router !== undefined || judge !== undefined || routes !== undefined || racers !== undefined || lanes !== undefined) {
      workspace.setCollaborationConfig({
        ...(router !== undefined ? { router } : {}),
        ...(judge !== undefined ? { judge } : {}),
        ...(routes !== undefined ? { routes } : {}),
        ...(racers !== undefined ? { racers } : {}),
        ...(lanes !== undefined ? { lanes } : {}),
      });
    }
    if (enabled !== undefined) workspace.setCollaborationEnabled(enabled);
    return workspace.collaborationSettings();
  });
  app.get('/api/chatgpt-pro', () => workspace.chatgptProSettings());
  app.post('/api/chatgpt-pro', (request, reply) => {
    const { enabled, executor, autoSyncGithub } = (request.body as any) || {};
    if (enabled === undefined && executor === undefined && autoSyncGithub === undefined) return reply.code(400).send({ error: 'Send enabled, executor, or autoSyncGithub.' });
    if (enabled !== undefined && typeof enabled !== 'boolean') return reply.code(400).send({ error: 'Send enabled as true or false.' });
    if (autoSyncGithub !== undefined && typeof autoSyncGithub !== 'boolean') return reply.code(400).send({ error: 'Send autoSyncGithub as true or false.' });
    if (executor !== undefined && executor !== null) {
      if (typeof executor !== 'object' || !isAgentId(executor.agent) || executor.agent === 'collaboration' || executor.agent === 'chatgpt') {
        return reply.code(400).send({ error: 'Choose a local agent to apply ChatGPT Pro’s suggestions.' });
      }
      if ((executor.model !== undefined && executor.model !== null && typeof executor.model !== 'string') || (executor.effort !== undefined && executor.effort !== null && typeof executor.effort !== 'string')) {
        return reply.code(400).send({ error: 'Choose a model and reasoning effort.' });
      }
      workspace.setChatgptProExecutor({ agent: executor.agent, ...(executor.model ? { model: executor.model } : {}), ...(executor.effort ? { effort: executor.effort } : {}) });
    } else if (executor === null) {
      workspace.setChatgptProExecutor(null);
    }
    if (autoSyncGithub !== undefined) workspace.setChatgptProAutoSyncGithub(autoSyncGithub);
    if (enabled !== undefined) workspace.setChatgptProEnabled(enabled);
    return workspace.chatgptProSettings();
  });
  // Turns an agent on or off, hides some of its models, or resets both.
  // The model quick background jobs use: null lets each job pick the small
  // model of the agent it would use anyway.
  const quickModelState = () => ({ choice: workspace.quickModel() });
  app.get('/api/quick-model', quickModelState);
  app.post('/api/quick-model', (request, reply) => {
    const { agent, model, effort } = (request.body as any) || {};
    if (agent === null) { workspace.setQuickModel(null); return quickModelState(); }
    if (!isAgentId(agent) || agent === 'collaboration' || agent === 'chatgpt') return reply.code(400).send({ error: 'Unknown agent.' });
    if ((model !== undefined && model !== null && typeof model !== 'string') || (effort !== undefined && effort !== null && typeof effort !== 'string')) return reply.code(400).send({ error: 'Choose a model and reasoning effort.' });
    workspace.setQuickModel({ agent, model: model || null, effort: effort || null });
    return quickModelState();
  });
  app.post('/api/agent-settings', (request, reply) => {
    const { agent, enabled, hiddenModels, favoriteModels, reset } = (request.body as any) || {};
    if (reset !== undefined) {
      if (reset !== true || agent !== undefined || enabled !== undefined || hiddenModels !== undefined || favoriteModels !== undefined) {
        return reply.code(400).send({ error: 'Unknown agent.' });
      }
      workspace.resetAgentSettings();
      return { ok: true };
    }
    if (favoriteModels !== undefined) {
      if (agent !== undefined || enabled !== undefined || hiddenModels !== undefined
        || !Array.isArray(favoriteModels) || !favoriteModels.every(item => item && typeof item === 'object'
        && isAgentId((item as any).agent)
        && typeof (item as any).model === 'string' && Boolean((item as any).model.trim()) && !(item as any).model.includes('\0') && (item as any).model.length <= 300
        && ((item as any).providerId === undefined || (typeof (item as any).providerId === 'string' && !(item as any).providerId.includes('\0') && (item as any).providerId.length <= 120)))) {
        return reply.code(400).send({ error: 'Send favoriteModels as a list of model entries.' });
      }
      workspace.setFavoriteModels(normalizeFavoriteModels(favoriteModels, null));
      return { ok: true };
    }
    if (!isAgentId(agent) || agent === 'collaboration' || agent === 'chatgpt') return reply.code(400).send({ error: 'Unknown agent.' });
    if (enabled === undefined && hiddenModels === undefined) return reply.code(400).send({ error: 'Send enabled or hiddenModels.' });
    if (enabled !== undefined && typeof enabled !== 'boolean') return reply.code(400).send({ error: 'Send enabled as true or false.' });
    if (hiddenModels !== undefined && !(Array.isArray(hiddenModels) && hiddenModels.every(model => typeof model === 'string' && model))) return reply.code(400).send({ error: 'Send hiddenModels as a list of model IDs.' });
    if (hiddenModels !== undefined) workspace.setHiddenModels(agent, hiddenModels);
    if (enabled !== undefined) workspace.setAgentEnabled(agent, enabled);
    return { ok: true };
  });
  app.get('/api/indirect-changes', () => ({ indirectChanges: indirectChanges() }));
  const alternativePreferences = () => ({ noteAlternatives: store.preference<boolean>('note-alternatives') === true, noteAlternativeRange: noteAlternativeRange(store.preference('note-alternative-range')) });
  app.get('/api/note-alternatives', alternativePreferences);
  app.post('/api/note-alternatives', (request, reply) => {
    const value = (request.body as any)?.noteAlternatives;
    const range = (request.body as any)?.noteAlternativeRange;
    if (typeof value !== 'boolean') return reply.code(400).send({ error: 'Send noteAlternatives as true or false.' });
    if (range !== undefined && (typeof range !== 'string' || !Object.hasOwn(NOTE_ALTERNATIVE_RANGES, range))) return reply.code(400).send({ error: 'Send noteAlternativeRange as few, balanced or many.' });
    store.transaction(() => {
      store.savePreference('note-alternatives', value);
      if (range !== undefined) store.savePreference('note-alternative-range', range);
    });
    return alternativePreferences();
  });
  app.post('/api/indirect-changes', (request, reply) => {
    const value = (request.body as any)?.indirectChanges;
    if (typeof value !== 'boolean') return reply.code(400).send({ error: 'Send indirectChanges as true or false.' });
    store.savePreference('indirect-changes', value || undefined);
    return { indirectChanges: value };
  });
  app.get('/api/precompile-background', () => ({ precompileBackground: precompileEnabled() }));
  app.post('/api/precompile-background', (request, reply) => {
    const value = (request.body as any)?.precompileBackground;
    if (typeof value !== 'boolean') return reply.code(400).send({ error: 'Send precompileBackground as true or false.' });
    store.savePreference('precompile-background', value ? undefined : false);
    precompiler.setEnabled(value);
    return { precompileBackground: value };
  });
  const eventStreams = new Set<ServerResponse>();
  app.addHook('preClose', async () => { for (const stream of eventStreams) stream.end(); });
  const SYNCED_SERVER_WRITES = /^\/api\/(?:quick-notes|quick-model|agent-settings|note-alternatives|indirect-changes|precompile-background|preferences\/|memory|skills|agents\/|collaboration|chatgpt-pro|tasks\/:id\/memory\/:suggestion)/;
  const notifySettingsSyncDirty = () => {
    options.connect?.bumpSyncRevision();
    for (const stream of eventStreams) {
      try { stream.write('event: settings-sync\ndata: {}\n\n'); } catch { /* Closed stream. */ }
    }
  };
  if (options.connect) {
    store.on('activity-change', notifySettingsSyncDirty);
    app.addHook('preClose', async () => { store.off('activity-change', notifySettingsSyncDirty); });
  }
  app.addHook('onResponse', async (request, reply) => {
    if (isRemoteProxiedRequest(request)) return;
    if (!options.connect || !['POST', 'PUT', 'PATCH', 'DELETE'].includes(request.method) || reply.statusCode >= 400) return;
    if (!SYNCED_SERVER_WRITES.test(request.routeOptions.url || '')) return;
    notifySettingsSyncDirty();
  });
  app.get('/api/events', (request, reply) => {
    const tunnelSession = getTunnelSession(request);
    if (tunnelSession && tunnelSession.expiresAtMs <= Date.now()) {
      return reply.code(401).send({ error: 'Sign in with Papilot Connect to access this workspace.', connectAuthRequired: true });
    }
    reply.hijack();
    eventStreams.add(reply.raw);
    reply.raw.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
    reply.raw.write('event: change\ndata: {}\n\n');
    let timer: NodeJS.Timeout | undefined;
    const change = () => { timer ??= setTimeout(() => { timer = undefined; reply.raw.write('event: change\ndata: {}\n\n'); }, 400); };
    // A manuscript build started or finished: the open PDF view reloads now
    // instead of at its next poll. The event names no paper.
    let paperTimer: NodeJS.Timeout | undefined;
    const paper = () => { paperTimer ??= setTimeout(() => { paperTimer = undefined; reply.raw.write('event: manuscript\ndata: {}\n\n'); }, 100); };
    // A compile, preview or conversion task changed: the task center refreshes.
    let taskCenterTimer: NodeJS.Timeout | undefined;
    const taskCenterChanged = () => { taskCenterTimer ??= setTimeout(() => { taskCenterTimer = undefined; reply.raw.write('event: task-center\ndata: {}\n\n'); }, 100); };
    // Coauthors' cursors on Overleaf come with the event, as they move.
    let presenceTimer: NodeJS.Timeout | undefined;
    const sendPresence = () => { presenceTimer = undefined; reply.raw.write(`event: presence\ndata: ${JSON.stringify(overleaf.cursors())}\n\n`); };
    const presence = () => { presenceTimer ??= setTimeout(sendPresence, 100); };
    sendPresence();
    workspace.on('change', change);
    overleaf.on('change', change);
    overleaf.on('presence', presence);
    manuscripts.on('change', paper);
    taskCenter.on('change', taskCenterChanged);
    const heartbeat = setInterval(() => reply.raw.write(': heartbeat\n\n'), 15000);
    let sessionExpiryTimer: NodeJS.Timeout | undefined;
    let offSessionRevoked: (() => void) | undefined;
    if (tunnelSession && options.connect) {
      const endForRevocation = () => {
        if (!reply.raw.destroyed) reply.raw.end();
      };
      offSessionRevoked = options.connect.onSessionRevoked(revokedId => {
        if (revokedId === null || revokedId === tunnelSession.id) endForRevocation();
      });
      const remainingMs = Math.max(0, tunnelSession.expiresAtMs - Date.now());
      sessionExpiryTimer = setTimeout(endForRevocation, remainingMs);
      sessionExpiryTimer.unref();
    }
    reply.raw.once('close', () => {
      eventStreams.delete(reply.raw);
      offSessionRevoked?.();
      if (sessionExpiryTimer) clearTimeout(sessionExpiryTimer);
      clearInterval(heartbeat); if (timer) clearTimeout(timer); if (paperTimer) clearTimeout(paperTimer); if (taskCenterTimer) clearTimeout(taskCenterTimer); if (presenceTimer) clearTimeout(presenceTimer); workspace.off('change', change); overleaf.off('change', change); overleaf.off('presence', presence); manuscripts.off('change', paper); taskCenter.off('change', taskCenterChanged);
    });
  });
  app.post('/api/reconnect', async () => { await workspace.connect(true); return workspace.snapshot().runtime; });
  // Papilot Writer's model providers: subscription sign-ins and API keys.
  const writer = async () => {
    workspace.assertAgentAllowed('papilot');
    const runtime = workspace.agents.papilot as WriterAgent;
    if (!(runtime instanceof WriterAgent)) throw Object.assign(new Error('Papilot Writer is not available.'), { statusCode: 404 });
    await runtime.preload();
    return runtime.credentials!;
  };
  app.get('/api/writer/auth', async () => (await writer()).status());
  app.post('/api/writer/keys', async request => { const body = (request.body || {}) as any, credentials = await writer(); credentials.setKey(string(body.provider, 'Provider', 64), string(body.key, 'API key', 4096)); return credentials.status(); });
  app.post('/api/writer/custom-api', async request => {
    const credentials = await writer();
    credentials.setCustomApi((request.body || {}) as Record<string, unknown>);
    return credentials.status();
  });
  app.post('/api/writer/custom-api/models', async request => {
    const details = await (await writer()).fetchCustomModels((request.body || {}) as Record<string, unknown>);
    return { models: details.map(model => model.id), details };
  });
  app.post('/api/writer/custom-api/test', async request => {
    await (await writer()).testCustomConnection((request.body || {}) as Record<string, unknown>);
    return { ok: true };
  });
  app.post<{ Params: { provider: string } }>('/api/writer/providers/:provider/remove', async request => { const credentials = await writer(); credentials.remove(request.params.provider); return credentials.status(); });
  app.post('/api/writer/logins', async request => {
    const body = (request.body || {}) as any, credentials = await writer();
    const enterprise = typeof body.enterprise === 'string' ? body.enterprise.trim().slice(0, 200) : '';
    return { id: credentials.login(string(body.provider, 'Provider', 64), enterprise), ...credentials.status() };
  });
  app.post<{ Params: { id: string } }>('/api/writer/logins/:id/code', async request => { const credentials = await writer(); credentials.input(request.params.id, string((request.body as any)?.code, 'Code', 4096)); return credentials.status(); });
  app.post<{ Params: { id: string } }>('/api/writer/logins/:id/cancel', async request => { const credentials = await writer(); credentials.cancel(request.params.id); return credentials.status(); });
  app.post<{ Params: { agent: string } }>('/api/runtime/:agent/usage', async (request, reply) => {
    const id = request.params.agent;
    if (!isAgentId(id)) return reply.code(400).send({ error: 'Unknown agent.' });
    workspace.assertAgentAllowed(id);
    const runtime = workspace.runtimes[id];
    if (!runtime.connected || !runtime.authenticated) return { usage: null };
    await workspace.readUsage(id);
    return { usage: runtime.usage };
  });
  app.post<{ Params: { agent: string } }>('/api/runtime/:agent/refresh', async (request, reply) => {
    const id = request.params.agent;
    if (!isAgentId(id)) return reply.code(400).send({ error: 'Unknown agent.' });
    workspace.assertAgentAllowed(id);
    const wake = (request.body as { wake?: unknown } | undefined)?.wake === true;
    await workspace.refreshAgent(id, wake, true);
    return { runtime: workspace.snapshot().runtimes?.[id] || workspace.runtimes[id] };
  });
  // Codex names reasoning efforts with short lowercase words (low, medium, xhigh).
  const agent = (value: unknown): AgentId => isAgentId(value) ? value : workspace.defaultAgentId();
  const requireMultiPaper = () => {
    if (options.singlePaper) throw Object.assign(new Error('This Papilot instance manages a single paper.'), { statusCode: 403 });
  };
  const effort = (value: unknown) => typeof value === 'string' && /^[a-z]{1,16}$/.test(value) ? value : undefined;
  const string = (value: unknown, name: string, max?: number) => { if (typeof value !== 'string' || !value.trim()) throw new Error(`${name} is required.`); if (max !== undefined && value.length > max) throw new Error(`${name} is required and must be no longer than ${max} characters.`); return value.trim(); };
  const helperModelSettings = (b: Record<string, unknown>) => {
    if (b.model !== undefined && (typeof b.model !== 'string' || b.model.length > 200)) throw new Error('Invalid model.');
    if (b.effort !== undefined && b.effort !== '' && !effort(b.effort)) throw new Error('Invalid reasoning effort.');
    return { model: b.model as string | undefined, effort: b.effort as string | undefined, serviceTier: b.serviceTier === undefined ? undefined : string(b.serviceTier, 'Service tier', 64) };
  };
  app.get('/api/projects/create-defaults', () => creations!.defaults());
  app.get<{ Querystring: { format?: string } }>('/api/universe', async request => {
    if (!universe) return { templates: [], error: 'Templates are not available here.' };
    const format = request.query.format === 'typst' ? 'typst' : 'latex';
    try { return { templates: await universe.templates(false, format) }; }
    catch (error) { return { templates: [], error: (error as Error).message }; }
  });
  app.post('/api/projects/create', request => { requireMultiPaper(); return creations!.create((request.body || {}) as any, (root, name) => workspace.addProject(root, name)); });
  app.post('/api/projects/open', async request => {
    requireMultiPaper();
    const opened = await openFolder((request.body || {}) as any, root => workspace.projectByPath(root), (root, name) => workspace.addProject(root, name));
    if ('project' in opened) documentSync.watch(opened.project);
    return opened;
  });
  // Hosts with their own file browser can register an existing repository
  // without selecting a default document or changing its build settings.
  app.post('/api/projects/register', async request => {
    requireMultiPaper();
    const root = await workspace.projectRoot(string((request.body as any)?.path, 'Repository path'));
    const added = await workspace.addProject(root);
    documentSync.watch(added);
    return { project: added };
  });
  if (!options.singlePaper) registerImportUpload(app, imports);
  app.post('/api/folders', request => listFolders((request.body || {}) as any));
  // The system picker appears on this computer's screen, so only a browser here may open it.
  app.post<{ Body: { path?: unknown; title?: unknown } }>('/api/folders/choose', async (request, reply) => {
    if (!isLocalRequest(request.headers, listener.port)) return { unavailable: true };
    const body = request.body || {}, title = typeof body.title === 'string' && body.title.trim() ? body.title.trim().slice(0, 200) : 'Choose a folder';
    const start = await nearestFolder(body.path), controller = new AbortController();
    const closed = () => { if (!reply.raw.writableFinished) controller.abort(); };
    reply.raw.on('close', closed);
    try { return await chooseFolder(title, start, controller.signal); }
    finally { reply.raw.off('close', closed); }
  });
  // A waiting picker request would otherwise hold shutdown open.
  app.addHook('preClose', async () => closeFolderPicker());
  // Legacy base64 clients still buffer JSON; browser file uploads use the streaming route above.
  app.post('/api/imports', { bodyLimit: 90 * 1024 * 1024 }, request => { requireMultiPaper(); return imports!.create((request.body || {}) as any); });
  app.get<{ Params: { id: string } }>('/api/imports/:id', request => { requireMultiPaper(); return imports!.get(request.params.id); });
  app.post<{ Params: { id: string } }>('/api/imports/:id/build', request => { requireMultiPaper(); return imports!.build(request.params.id, (request.body || {}) as any); });
  app.post<{ Params: { id: string } }>('/api/imports/:id/repair', request => { requireMultiPaper(); return imports!.build(request.params.id, (request.body || {}) as any, (root, error) => workspace.repairImport(root, error, { agent: agent((request.body as any)?.agent) })); });
  app.post<{ Params: { id: string } }>('/api/imports/:id/finish', request => { requireMultiPaper(); return imports!.finish(request.params.id, (root, name) => workspace.addProject(root, name)); });
  app.post<{ Params: { id: string } }>('/api/projects/:id/rename', project(), request => workspace.renameProject(request.params.id, string((request.body as any).name, 'Paper name', 120)));
  // The folder new task worktrees are created in. Existing tasks keep the
  // working copies they already have, so nothing has to be idle for this.
  const repositories = () => store.projects().map(project => project.path);
  app.get<{ Params: { id: string } }>('/api/projects/:id/workspace', project(), async request => readWorkspacePath(store.project(request.params.id).path, repositories()));
  app.post<{ Params: { id: string } }>('/api/projects/:id/workspace', project(), async request =>
    writeWorkspacePath(store.project(request.params.id).path, (request.body as any)?.worktrees, repositories()));
  // The shared fallback for repositories without their own "worktrees"
  // setting. It applies to later tasks only; existing ones keep their folders.
  app.get('/api/workspace-default', () => readWorkspaceDefault(store));
  app.post('/api/workspace-default', async request => writeWorkspaceDefault(store, (request.body as any)?.path));
  const paperIdle = (id: string) => { if (manuscripts.busyForProject(id) || changes.busyForProject(id)) throw Object.assign(new Error('Wait for this paper’s PDF build to finish before changing its path or removing it.'), { statusCode: 409 }); };
  const warmProjects = new Set<string>();
  const warmedRounds = new Set<string>();
  const warmRetries = new Map<string, { attempts: number; retryAt: number }>();
  const roundInvalidatedAt = new Map<string, number>();
  const taskInvalidatedAt = new Map<string, number>();
  const projectInvalidatedAt = new Map<string, number>();
  const lastManuscriptSeen = new Map<string, number>();
  const WARM_REVIEW_TASKS = 12;
  const MAX_WARM_PROJECTS = 32;
  const WARM_RETRY_MS = Math.max(10, options.warmRetryMs ?? 15_000);
  const WARM_REVISIT_GAP_MS = Math.max(20, Math.round(WARM_RETRY_MS * 1.5));
  const MAX_WARM_ATTEMPTS = 3;
  let warmInvalidationSeq = 0;
  let warming = false;
  let warmAgain = false;
  let appClosed = false;
  let warmTimer: ReturnType<typeof setTimeout> | null = null;
  let warmTimerAt = Infinity;
  const warmRoundKey = (projectId: string, taskName: string, round: number) => JSON.stringify([projectId, taskName, round]);
  const warmTaskKey = (projectId: string, taskName: string) => JSON.stringify([projectId, taskName]);
  const setBoundedEpoch = (map: Map<string, number>, key: string) => {
    map.delete(key);
    map.set(key, ++warmInvalidationSeq);
    if (map.size > 512) map.delete(map.keys().next().value!);
  };
  const isWarmStale = (projectId: string, taskName: string, key: string, epoch: number) =>
    (projectInvalidatedAt.get(projectId) ?? 0) > epoch
    || (taskInvalidatedAt.get(warmTaskKey(projectId, taskName)) ?? 0) > epoch
    || (roundInvalidatedAt.get(key) ?? 0) > epoch;
  const registerWarmProject = (projectId: string, prioritize = false) => {
    if (prioritize) warmProjects.delete(projectId);
    if (!warmProjects.has(projectId)) {
      warmProjects.add(projectId);
      if (warmProjects.size > MAX_WARM_PROJECTS) warmProjects.delete(warmProjects.keys().next().value!);
    }
  };
  const markRoundWarmed = (key: string) => {
    warmedRounds.delete(key);
    warmedRounds.add(key);
    if (warmedRounds.size > 512) warmedRounds.delete(warmedRounds.keys().next().value!);
    warmRetries.delete(key);
  };
  const invalidateWarmRound = (key: string) => {
    warmedRounds.delete(key);
    warmRetries.delete(key);
    setBoundedEpoch(roundInvalidatedAt, key);
  };
  const forgetTaskWarmup = (projectId: string, taskName: string) => {
    setBoundedEpoch(taskInvalidatedAt, warmTaskKey(projectId, taskName));
    const prefix = JSON.stringify([projectId, taskName]).slice(0, -1) + ',';
    for (const key of [...warmedRounds]) if (key.startsWith(prefix)) warmedRounds.delete(key);
    for (const key of [...warmRetries.keys()]) if (key.startsWith(prefix)) warmRetries.delete(key);
  };
  const forgetProjectWarmup = (projectId: string) => {
    setBoundedEpoch(projectInvalidatedAt, projectId);
    warmProjects.delete(projectId);
    lastManuscriptSeen.delete(projectId);
    const prefix = JSON.stringify([projectId]).slice(0, -1) + ',';
    for (const key of [...warmedRounds]) if (key.startsWith(prefix)) warmedRounds.delete(key);
    for (const key of [...warmRetries.keys()]) if (key.startsWith(prefix)) warmRetries.delete(key);
  };
  const recordWarmRetry = (key: string) => {
    const attempts = (warmRetries.get(key)?.attempts ?? 0) + 1;
    const retryAt = Date.now() + WARM_RETRY_MS * attempts;
    warmRetries.set(key, { attempts, retryAt });
    return { attempts, retryAt };
  };
  const scheduleWarmDrain = (delayMs: number) => {
    if (appClosed) return;
    const delay = Math.max(10, delayMs), targetAt = Date.now() + delay;
    if (warmTimer && warmTimerAt <= targetAt) return;
    if (warmTimer) clearTimeout(warmTimer);
    warmTimerAt = targetAt;
    warmTimer = setTimeout(() => {
      warmTimer = null;
      warmTimerAt = Infinity;
      warmAgain = true;
      void drainWarmup();
    }, delay);
    warmTimer.unref?.();
  };
  const eligibleWarmTasks = (projectId: string) => store.tasks()
    .filter(entry => entry.projectId === projectId && entry.status === 'reviewing' && !entry.archivedAt
      && entry.mode !== 'review' && entry.mode !== 'citations' && !taskFinished(entry)
      && Number.isSafeInteger(entry.review?.round) && (entry.review?.round ?? 0) >= 1)
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .slice(0, WARM_REVIEW_TASKS);
  const drainWarmup = async () => {
    if (warming || appClosed) return;
    warming = true;
    try {
      do {
        warmAgain = false;
        const attemptedInPass = new Set<string>();
        let nextRetryAt = Infinity;
        while (!appClosed) {
          const now = Date.now();
          let picked: { project: { id: string; path: string }; task: { name: string }; round: number; key: string } | undefined;
          // Prioritize the most recently opened paper first, warming one task at
          // a time in exact `updatedAt` descending order so metadata fetches stay
          // bounded and newly published rounds never wait behind a large backlog.
          for (const projectId of [...warmProjects].reverse()) {
            const currentProject = store.findProject(projectId);
            if (!currentProject || !fs.existsSync(currentProject.path)) continue;
            for (const candidate of eligibleWarmTasks(projectId)) {
              const round = candidate.review!.round!, key = warmRoundKey(projectId, candidate.name, round);
              if (warmedRounds.has(key) || attemptedInPass.has(key)) continue;
              const retry = warmRetries.get(key);
              if (retry) {
                if (retry.attempts >= MAX_WARM_ATTEMPTS) continue;
                if (retry.retryAt > now) { nextRetryAt = Math.min(nextRetryAt, retry.retryAt); continue; }
              }
              picked = { project: currentProject, task: candidate, round, key };
              break;
            }
            if (picked) break;
          }
          if (!picked) break;
          attemptedInPass.add(picked.key);
          const epoch = warmInvalidationSeq;
          const outcome = await speculateRound(connectReview, picked.project.path, picked.task.name, picked.round, ['after', 'before'], app, { ifIdle: true, priority: 'warmup' });
          if (appClosed) break;
          if (isWarmStale(picked.project.id, picked.task.name, picked.key, epoch)) { warmAgain = true; continue; }
          if (outcome === 'done') markRoundWarmed(picked.key);
          else if (outcome === 'busy') {
            // A reservation can clear just after this pass; keep the round queued instead of dropping it.
            nextRetryAt = Math.min(nextRetryAt, Date.now() + WARM_RETRY_MS);
          } else {
            const retry = recordWarmRetry(picked.key);
            if (retry.attempts < MAX_WARM_ATTEMPTS) nextRetryAt = Math.min(nextRetryAt, retry.retryAt);
          }
        }
        if (!appClosed && nextRetryAt < Infinity) scheduleWarmDrain(nextRetryAt - Date.now());
      } while (warmAgain && !appClosed);
    } finally {
      warming = false;
    }
  };
  const warmProjectReviews = (projectId: string) => {
    const currentProject = store.findProject(projectId);
    if (!currentProject || !fs.existsSync(currentProject.path)) return;
    const now = Date.now(), lastSeen = lastManuscriptSeen.get(projectId) ?? 0;
    // Use per-project inactivity rather than a server-wide active project so
    // multiple tabs polling different papers every 5 s cannot reopen exhausted
    // retries, while returning to a paper after an idle gap can recover.
    const revisited = (now - lastSeen) >= WARM_REVISIT_GAP_MS;
    lastManuscriptSeen.set(projectId, now);
    registerWarmProject(projectId, true);
    if (revisited) {
      const prefix = JSON.stringify([projectId]).slice(0, -1) + ',';
      for (const [key, retry] of [...warmRetries]) {
        if (key.startsWith(prefix) && retry.attempts >= MAX_WARM_ATTEMPTS && retry.retryAt <= now) warmRetries.delete(key);
      }
    }
    warmAgain = true;
    void drainWarmup();
  };
  const forgetPaper = (id: string, previousPath?: string) => {
    forgetProjectWarmup(id);
    if (previousPath) cancelProjectSpeculations(app, previousPath);
    manuscripts.forgetProject(id);
    changes.forgetProject(id);
    htmlReading.forgetProject(id);
    documentSync.unwatch(id);
  };
  app.post<{ Params: { id: string } }>('/api/projects/:id/path', async request => {
    requireMultiPaper();
    const id = request.params.id, body = request.body as any, previousPath = store.findProject(id)?.path;
    const result = await workspace.changeProjectPath(id, string(body?.path, 'Repository path', 4000), () => paperIdle(id), body?.name === undefined ? undefined : string(body.name, 'Paper name', 120));
    const updatedPath = store.findProject(id)?.path;
    if (previousPath && updatedPath && updatedPath !== previousPath) {
      forgetPaper(id, previousPath); documentSync.watch(store.project(id)); overleaf.moved(id);
    }
    return result;
  });
  app.post<{ Params: { id: string } }>('/api/projects/:id/remove', request => {
    requireMultiPaper();
    const id = request.params.id, previousPath = store.findProject(id)?.path;
    const result = workspace.removeProject(id, () => paperIdle(id));
    forgetPaper(id, previousPath); overleaf.removed(id); return result;
  });
  // A skill's name: what the author typed after "/".
  const skillName = (value: unknown) => typeof value === 'string' && /^[a-z0-9][a-z0-9-]{0,47}$/.test(value) ? value : undefined;
  // Text the author may leave empty when a skill or review feedback says enough.
  const optional = (value: unknown, name: string, max?: number) => value === undefined || value === '' ? '' : string(value, name, max);
  // Each new note's source lookup while it runs, by note ID.
  const locating = new Map<string, Promise<void>>();
  app.get<{ Params: { id: string } }>('/api/projects/:id/skills', project(), request => {
    const root = store.project(request.params.id).path, format = documentFormat(root);
    // AI review writes its notes on the PDF, which a Markdown document does not have.
    return { skills: loadSkills(root).filter(skill => (!skill.formats || skill.formats.includes(format)) && !(format === 'markdown' && skill.output === 'annotations')).map(listedSkill) };
  });
  app.post('/api/tasks', { config: { resource: { project: 'projectId', from: 'body' } }, bodyLimit: 64 * 1024 * 1024 }, async request => {
    const b = request.body as any, skill = skillName(b.skill), attachments = attachmentIds(b.attachments), browserResources = parseBrowserResources(b.browserResources);
    if (b.annotations !== undefined && (!Array.isArray(b.annotations) || b.annotations.some((id: unknown) => typeof id !== 'string' || !id || id.length > 64))) throw new Error('Select valid PDF notes for this task.');
    const annotations: string[] | undefined = b.annotations, groupInstructions = parseGroupInstructions(b.groupInstructions);
    // A note written seconds ago may still be finding its source.
    if (annotations?.length) await Promise.all(annotations.map(note => locating.get(note)));
    const id = string(b.id, 'Task ID', 64), projectId = string(b.projectId, 'Paper ID', 64);
    // A skill submission uses the same task endpoint and retry identity as
    // editing. A retry returns the task, preparing it again if that failed.
    const existing = store.findTask(id);
    if (existing) { if (existing.projectId !== projectId) throw new Error('Invalid task ID.'); return workspace.retryTask(existing.id); }
    // AI review compiles the task's own copy of the manuscript, so it does not wait for the preview.
    const reviewing = Boolean(skill && findSkill(store.project(projectId).path, skill).output === 'annotations');
    // Derive context on the host from the PDF/source snapshot; clients only
    // submit note IDs. Preserve each mark's own build, including older marks.
    const selectedNotes = store.annotations(projectId).filter(note => annotations?.includes(note.id));
    const noteContexts: Record<string, TaskNoteContext> = {};
    for (const key of new Set(selectedNotes.map(note => note.key))) {
      const scope = await manuscripts.noteSections(projectId, key, selectedNotes.filter(note => note.key === key)).catch(() => null);
      if (scope) for (const note of selectedNotes.filter(note => note.key === key)) {
        const context = scope.contexts[note.id];
        if (context) noteContexts[note.id] = { note, context };
      }
    }
    const document = b.document === undefined ? undefined : await checkDocument(store.project(projectId).path, b.document);
    const instructions = skill || annotations?.length || attachments.length || browserResources.length ? optional(b.instructions, 'Instructions') : string(b.instructions, 'Instructions');
    const created = await workspace.createTask({ id, projectId, document, noteContexts, ...(reviewing ? { prepareReview: (worktree: string, document?: string) => manuscripts.captureReview(store.project(projectId).path, worktree, id, document, projectId) } : {}), title: string(b.title, 'Task title', 120), permissions: b.permissions, instructions, skill, annotations, groupInstructions, attachments, browserResources, agent: agent(b.agent), model: typeof b.model === 'string' ? b.model : undefined, effort: effort(b.effort), serviceTier: b.serviceTier === undefined ? undefined : string(b.serviceTier, 'Service tier', 64) });
    if (instructions.trim()) inputHistory.record(instructions);
    return created;
  });
  // Retry for a task whose preparation failed; it answers at once as well.
  app.post<{ Params: { id: string } }>('/api/tasks/:id/prepare', task, request => workspace.retryTask(request.params.id));
  app.post<{ Params: { id: string } }>('/api/tasks/:id/retry', task, request => workspace.retryTurn(request.params.id));
  app.post<{ Params: { id: string } }>('/api/tasks/:id/agent', task, request => {
    const body = (request.body || {}) as any;
    if (!isAgentId(body.agent)) throw new Error('Choose a valid destination agent.');
    for (const key of ['model', 'effort', 'serviceTier']) if (body[key] !== undefined && typeof body[key] !== 'string') throw new Error('Choose valid destination model settings.');
    return workspace.switchTaskAgent(request.params.id, { agent: body.agent, model: body.model, effort: body.effort, serviceTier: body.serviceTier, permissions: body.permissions, stop: body.stop === true })
      // The author's own choice stands after a merge, too.
      .then(task => task.mergeReturn ? store.updateTask(task.id, { mergeReturn: null }) : task);
  });
  app.get<{ Params: { id: string }; Querystring: { since?: string } }>('/api/tasks/:id/items', task, request => {
    store.task(request.params.id);
    const result = store.itemsSince(request.params.id, typeof request.query.since === 'string' ? request.query.since : undefined);
    return { ...result, items: result.items.map(({ rawText: _, ...item }) =>
      item.type === 'assistant' || item.type === 'reviewOutput'
        ? { ...item, text: assistantSummary(item.text, item.status === 'inProgress', { noteLinks: false }) }
        : item) };
  });
  const returnedAnnotationId = (task: string, note: string) => 'returned-' + createHash('sha256').update(JSON.stringify([task, note])).digest('hex').slice(0, 40);
  const submittedAnnotation = (task: Task, id: string) => {
    // A failed preparation can still release the original note on deletion.
    if (task.preparation || task.status === 'preparing' || task.status === 'deleting') return undefined;
    const note = store.findAnnotation(task.projectId, id);
    return note?.taskId === task.id && note.deletedAt === undefined && !isTaskReviewNote(note) ? note : undefined;
  };
  const noteReturnState = (copy: Annotation | undefined): NoteReturnState => {
    if (!copy || copy.deletedAt !== undefined) return { returned: false };
    return { returned: true, undoReturnAt: copy.taskId ? undefined : copy.createdAt };
  };
  function observeReturn(copy: Annotation) {
    const previous = noteReturnState(store.findAnnotation(copy.projectId, copy.id)).undoReturnAt;
    return () => {
      const annotation = store.findAnnotation(copy.projectId, copy.id);
      const state = noteReturnState(annotation);
      return state.undoReturnAt !== undefined ? { ...state, annotation, moved: state.undoReturnAt !== previous } : state;
    };
  }
  function observeReturnUndo(task: Task, action: string) {
    const copies = store.reviewReturns(task.projectId, task.id, action);
    return () => copies.flatMap(copy => {
      const current = store.findAnnotation(copy.projectId, copy.id);
      if (!current || current.createdAt !== copy.createdAt || current.deletedAt === undefined || current.returnAction?.id !== action || !current.returnAction.undone) return [];
      const { id, createdAt, projectId } = current, { key, originalId } = current.returnAction;
      return [{ key, returned: false, moved: copy.deletedAt === undefined, removed: { id, projectId, createdAt, originalId } }];
    });
  }
  app.get<{ Params: { id: string } }>('/api/tasks/:id/note-results', task, async request => {
    const task = store.task(request.params.id), client = await connectReview(store.project(task.projectId).path);
    const notes = await taskNoteResults(task, store.items(task.id), store.runs().filter(run => run.taskId === task.id), client);
    const current = store.task(task.id);
    for (const result of notes) {
      const id = result.note.id;
      if (id && !result.note.anchor?.round && submittedAnnotation(current, id))
        Object.assign(result, noteReturnState(store.findAnnotation(task.projectId, returnedAnnotationId(task.id, id))));
    }
    return { notes };
  });
  function returnCopy(task: Task, noteId: string, decision?: { id: string; key: string }): Annotation | undefined {
    const note = submittedAnnotation(task, noteId);
    const snapshot = store.items(task.id).find(item => item.type === 'user' && item.meta?.notes?.some(summary => summary.id === noteId && !summary.anchor?.round));
    if (!note || !snapshot) return;
    const { taskId: _, context: _context, groupInstruction: _oldInstruction, aiReview: _adoption, returnDecisions: _decisions, returnAction: _action, returnReplay: _replay, returnReplays: _replays, ...copy } = note;
    const document = note.document ?? manuscripts.documentOf(note.projectId, note.key) ?? task.document;
    const groupInstruction = note.group && (snapshot.meta?.groupInstructions?.[canonicalGroup(note.group)] ?? note.groupInstruction);
    return { ...copy, id: returnedAnnotationId(task.id, noteId), ...(decision ? { returnAction: { ...decision, taskId: task.id, originalId: noteId } } : {}), createdAt: Date.now(), ...(document ? { document } : {}), ...(groupInstruction ? { groupInstruction } : {}) };
  }
  app.get<{ Params: { id: string; note: string } }>('/api/tasks/:id/notes/:note/return', task, request => {
    const task = store.task(request.params.id);
    const copy = store.findAnnotation(task.projectId, returnedAnnotationId(task.id, request.params.note));
    if (!copy || copy.taskId || copy.deletedAt !== undefined) throw new Error('A selected PDF note is no longer available. Refresh the manuscript and try again.');
    return copy;
  });
  app.post<{ Params: { id: string; note: string }; Body: { receipt?: boolean; replay?: string; expected?: number } }>('/api/tasks/:id/notes/:note/return', task, request => {
    const copy = returnCopy(store.task(request.params.id), request.params.note);
    if (!copy) throw new Error('Only submitted manuscript annotations can be returned.');
    const prior = store.findAnnotation(copy.projectId, copy.id), replay = request.body?.replay;
    if (replay !== undefined) {
      if (prior && (prior.returnReplay === replay || prior.returnReplays?.includes(replay)))
        return { ...prior, moved: prior.returnReplay === replay && !prior.taskId && prior.deletedAt === undefined };
      if (request.body.expected !== undefined && (prior?.deletedAt === undefined || prior.createdAt !== request.body.expected))
        throw new Error('A selected PDF note is no longer available. Refresh the manuscript and try again.');
      copy.returnReplay = string(replay, 'Review action ID', 80);
    }
    const saved = store.returnAnnotation(copy);
    return request.body?.receipt ? { ...saved, moved: !prior || (prior.deletedAt !== undefined && saved.deletedAt === undefined) } : saved;
  });
  app.post<{ Params: { id: string; note: string }; Body: { createdAt: number } }>('/api/tasks/:id/notes/:note/undo-return', task, request => {
    const task = store.task(request.params.id), noteId = request.params.note;
    if (!submittedAnnotation(task, noteId)) throw new Error('Note not found.');
    const copy = store.findAnnotation(task.projectId, returnedAnnotationId(task.id, noteId));
    if (!copy || copy.taskId || copy.createdAt !== request.body?.createdAt) return noteReturnState(copy);
    if (copy.deletedAt === undefined) store.deleteAnnotation(copy.projectId, copy.id);
    return { returned: false, removed: copy.id };
  });
  // A task's file in the editor beside its review. The review engine reads
  // it from the task's worktree and reviews a save in a new round; a save
  // waits like any review action that writes the task's files. The editor
  // works on \n line breaks, so a CRLF file shows no changes in its text.
  const taskSource = (read: SourceFileRead): SourceFile => ({ file: read.file, revision: read.revision, text: read.text, base: read.base, round: read.round, before: read.before, reviewed: read.reviewed && !read.text.includes('\r'), reverted: read.reverted, ...(read.worded ? { worded: read.worded } : {}), ...(read.readOnly ? { readOnly: true } : {}), passage: [0, 0], focus: [0, 0], drifted: false });
  app.get<{ Params: { id: string }; Querystring: { file?: string; round?: number } }>('/api/tasks/:id/source', {
    ...task,
    schema: { querystring: { type: 'object', properties: { file: { type: 'string' }, round: { type: 'integer', minimum: 1 } } } },
  }, async request => {
    const current = store.task(request.params.id), file = string(request.query.file, 'Source file', 1024);
    const round = request.query.round;
    return retryReviewRead(connectReview, store.project(current.projectId).path, async client =>
      taskSource(await client.get<SourceFileRead>(`${taskRoute(current.name)}/source/file?file=${encodeURIComponent(file)}${round !== undefined ? `&round=${round}` : ''}`)));
  });
  app.post<{ Params: { id: string } }>('/api/tasks/:id/source', { ...task, bodyLimit: 64 * 1024 * 1024 }, async request => {
    const current = store.task(request.params.id), project = store.project(current.projectId), b = (request.body || {}) as any;
    const client = await connectReview(project.path), route = `${taskRoute(current.name)}/source/file`;
    const input = { id: string(b.id, 'Source edit ID', 80), round: b.round, file: string(b.file, 'Source file', 1024), revision: b.revision, text: b.text };
    const value = await workspace.reviewWrite(current.id, true, async () => {
      const response = await fetch(client.url + route, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Review-Token': client.token }, body: JSON.stringify(input), signal: AbortSignal.timeout(120000) });
      const value = await response.json() as { error?: string; source?: SourceFileRead };
      if (!confirmedReviewResponse(response.status, value, current.name)) throw new Error('The source edit could not be confirmed. Check task status before retrying.');
      return value;
    }, { route, body: input });
    if (value.error || !value.source) throw Object.assign(new Error(value.error || 'The source edit could not be confirmed. Check task status before retrying.'), { statusCode: 409 });
    store.updateTask(current.id, { error: null });
    settle(workspace, current.id);
    // The review continues from this state, as after an edit made in it.
    const { source, ...state } = value;
    return { source: taskSource(source), state: annotateReviewState(rewriteReviewJson(state, `/review/${project.id}`), store.tasks().filter(item => item.projectId === project.id)) };
  });
  app.get<{ Params: { id: string }; Querystring: { key: string } }>('/api/tasks/:id/note-options', task, async request => {
    const project = store.project(store.task(request.params.id).projectId);
    return retryReviewRead(connectReview, project.path, async client =>
      (await noteOptionContext(store, store.task(request.params.id), string(request.query.key, 'Note key', 200), client)).options);
  });
  app.get<{ Params: { id: string }; Querystring: { key: string; round: string; option: string; retry?: string; comparison?: string; background?: string } }>('/api/tasks/:id/note-options/preview', task, async request => {
    const project = store.project(store.task(request.params.id).projectId);
    return retryReviewRead(connectReview, project.path, async client => {
      const current = store.task(request.params.id);
      const context = await noteOptionContext(store, current, string(request.query.key, 'Note key', 200), client);
      if (context.options.round !== Number(request.query.round)) throw new Error('The review changed. Reload the options.');
      if (request.query.comparison && request.query.comparison !== context.options.comparisonKey) throw new Error('The review changed. Reload the options.');
      const option = context.options.options.find(option => option.id === request.query.option);
      // An accepted alternative keeps its own comparison; the round shows the proposal.
      const accepted = Boolean(option && option.id === context.options.selected && replacesProposal(option, context.units));
      if (request.query.option === context.options.selected && !accepted && (!context.rejected.length || context.options.locked)) return rewriteReviewJson(context.detail, `/review/${current.projectId}`);
      if (context.options.locked && !accepted) throw new Error(context.options.locked);
      if (!option) throw new Error('This option is no longer available.');
      if (option.previewError && request.query.retry !== '1') throw new Error(option.previewError);
      const detail = await client.post(`${taskRoute(current.name)}/source/options/preview`, { id: option.id, round: context.options.round, edits: option.edits, rejected: context.rejected, background: request.query.background === '1' }, 1850000);
      if (option.previewError) {
        delete option.previewError;
        store.savePreference(noteOptionsKey(current.id, context.options.key, context.options.round), context.options);
      }
      return rewriteReviewJson(detail, `/review/${current.projectId}`);
    });
  });
  app.post<{ Params: { id: string }; Body: { key: string; round: number; option?: string; id?: string; accept?: boolean; reject?: boolean } }>('/api/tasks/:id/note-options', task, async request => {
    const current = store.task(request.params.id), client = await connectReview(store.project(current.projectId).path), body = request.body;
    const context = await noteOptionContext(store, current, string(body.key, 'Note key', 200), client);
    if (context.options.round !== body.round) throw new Error('The review changed. Reload the options.');
    if ((body.reject !== undefined && typeof body.reject !== 'boolean') || (body.accept !== undefined && typeof body.accept !== 'boolean') || (body.accept && body.reject)) throw new Error('Invalid review action.');
    // A confirmed decision may have lost its HTTP response. Let the journal
    // verify an exact replay even though the note is now reviewed; it rejects
    // new IDs, changed actions and undone decisions without touching source.
    const decision = body.reject || (body.accept && body.option === context.options.selected);
    if (context.options.locked && !(decision && context.options.locked === 'This note includes a reviewed change. Undo that decision before replacing it.')) throw new Error(context.options.locked);
    if (body.option) {
      const option = context.options.options.find(option => option.id === body.option);
      if (!option) throw new Error('This option is no longer available.');
      if (!body.accept && !body.reject) return context.options;
      // Reject the note's published edits directly, even if an alternative is
      // being previewed. Accepting an alternative is a decision in this round
      // with the alternative's wording: no new round or build, so the other
      // notes stay open and keep their prepared PDFs. No feedback draft.
      const wording = body.accept && replacesProposal(option, context.units) ? { edits: option.edits } : {};
      const route = `${taskRoute(current.name)}/decide`, input = { id: string(body.id, 'Review action ID', 80), round: body.round, changes: option.edits.map(edit => edit.unit), action: body.reject ? 'reject' : 'accept', ...(body.reject ? { noteKey: body.key } : {}), ...wording };
      const copy = body.reject && context.note.note.id && !context.note.note.anchor?.round ? returnCopy(current, context.note.note.id, { id: input.id, key: body.key }) : undefined;
      const readReturn = copy && observeReturn(copy);
      const result = await workspace.reviewWrite(current.id, true, async () => {
        const response = await fetch(client.url + route, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Review-Token': client.token }, body: JSON.stringify(input), signal: AbortSignal.timeout(120000) });
        const value = await response.json() as { error?: string };
        if (!confirmedReviewResponse(response.status, value, current.name)) throw new Error('The review action could not be confirmed. Check task status before retrying.');
        return value;
      }, { route, body: input, ...(copy ? { returnNote: copy } : {}) });
      if (result.error) throw new Error(result.error);
      const noteReturn = readReturn?.();
      await workspace.refresh(current.id);
      const options = (await noteOptionContext(store, store.task(current.id), body.key, client)).options;
      return noteReturn ? { ...options, noteReturn } : options;
    }
    throw new Error('Select an existing option.');
  });
  // Once every change of a task is decided, compile in the background what
  // applying it will write, so the manuscript's PDF is ready or on its way
  // when the author saves it. Individual decisions start no build.
  const predict = (taskId: string) => {
    const current = store.task(taskId), project = store.project(current.projectId);
    if (!current.deferred || current.mode === 'review' || current.delivery?.pending || current.status === 'deleting' || (current.review?.counts.pending ?? 0) > 0) return;
    void (async () => {
      const client = await connectReview(project.path);
      // What applying writes: the accepted text merged with the files on
      // disk as the application merges them, or nothing while it would conflict.
      const preview = await client.get<{ files: Record<string, string | null> | null }>(`${taskRoute(current.name)}/preview`);
      if (preview.files) await manuscripts.predict(manuscripts.existingSession(project.id, current.document), project.path, Object.fromEntries(Object.entries(preview.files).map(([file, data]) => [file, data === null ? null : Buffer.from(data, 'base64')])));
    })().catch(() => undefined);
  };
  // A task's final selection: predict what applying it writes.
  const decided = (taskId: string) => { if (store.findTask(taskId)) predict(taskId); };
  // Once a review round finishes publishing (or settles back into reviewing
  // after a queued follow-up or reconciliation), pre-compile its full PDFs at
  // `publish` priority ahead of historical warm-up so side-by-side opens are ready.
  const published = (taskId: string, round: number, info?: { settled?: boolean }) => {
    const current = store.findTask(taskId);
    if (!current || !Number.isSafeInteger(round) || round < 1) return;
    const key = warmRoundKey(current.projectId, current.name, round);
    // A genuine republication can repair a round in place (e.g. source-only
    // -> compiled). Invalidate prior warm state and round metadata before
    // checking whether the task can speculate immediately so a later settle
    // or restore does not deduplicate against stale state.
    const eligible = !current.archivedAt && current.mode !== 'review' && current.mode !== 'citations' && current.status === 'reviewing' && !taskFinished(current);
    if (!info?.settled) {
      invalidateWarmRound(key);
      const currentProject = store.findProject(current.projectId);
      if (currentProject) {
        invalidateRoundInfo(currentProject.path, current.name, round);
        // Cancel any obsolete in-flight warm-up when the task cannot speculate
        // immediately (e.g. queued follow-up) so a subsequent settlement is not
        // blocked by stale reservations.
        if (!eligible) cancelTaskSpeculations(app, currentProject.path, current.name);
      }
    }
    if (!eligible) return;
    if (info?.settled && warmedRounds.has(key)) return;
    try {
      const project = store.project(current.projectId);
      if (!fs.existsSync(project.path)) return;
      warmRetries.delete(key);
      const epoch = warmInvalidationSeq;
      void speculateRound(connectReview, project.path, current.name, round, ['after', 'before'], app, {
        priority: 'publish',
        ...(info?.settled ? { ifIdle: true } : {}),
      }).then(outcome => {
        if (appClosed || isWarmStale(current.projectId, current.name, key, epoch)) return;
        if (outcome === 'done') markRoundWarmed(key);
        else if (outcome === 'busy') {
          registerWarmProject(current.projectId);
          warmAgain = true;
          void drainWarmup();
        } else {
          const retry = recordWarmRetry(key);
          registerWarmProject(current.projectId);
          if (retry.attempts < MAX_WARM_ATTEMPTS) scheduleWarmDrain(retry.retryAt - Date.now());
        }
      });
    } catch { /* The project is gone. */ }
  };
  workspace.on('decided', decided);
  workspace.on('published', published);
  app.addHook('onClose', async () => {
    appClosed = true;
    if (warmTimer) { clearTimeout(warmTimer); warmTimer = null; }
    workspace.off('decided', decided);
    workspace.off('published', published);
    cancelSpeculativePapers(app, true);
  });
  app.post<{ Params: { id: string } }>('/api/tasks/:id/predict', task, request => {
    predict(store.task(request.params.id).id);
    return { ok: true };
  });
  app.get<{ Params: { id: string }; Querystring: { file?: string; start?: string; end?: string } }>('/api/tasks/:id/source/place', task, async request => {
    const current = store.task(request.params.id), project = store.project(current.projectId), round = current.review?.round;
    if (!round || !current.worktree) return { place: null };
    const { file, start, end } = request.query;
    const build = await fullPaperSource(connectReview, project.path, current.name, round);
    const found = await placeCompiledSource(manuscripts, build, file, start, end, undefined, undefined, current.worktree);
    return found.place ? { place: found.place, key: build.key, url: `/api/tasks/${encodeURIComponent(current.id)}/pdf?round=${round}&build=${build.key}` } : found;
  });
  app.get<{ Params: { id: string }; Querystring: { round?: string; version?: string; download?: string; retained?: string; metadata?: string; build?: string } }>('/api/tasks/:id/pdf', task, async (request, reply) => {
    const task = store.task(request.params.id), project = store.project(task.projectId);
    const round = request.query.round === undefined ? task.review?.round : Number(request.query.round);
    const side = request.query.version || 'after';
    if (!round || !Number.isSafeInteger(round) || round < 1 || (side !== 'before' && side !== 'after')) return reply.code(400).send({ error: 'Select an existing review round and either the before or after PDF.' });
    if (request.query.metadata === '1') {
      if (request.query.retained !== '1' || side !== 'after' || request.query.build !== undefined) return reply.code(400).send({ error: 'Select an existing review round and either the before or after PDF.' });
      const { key, errors } = await retainedPaperBuild(connectReview, project.path, task.name, round);
      return reply.header('Cache-Control', 'no-store').send({ url: `/api/tasks/${encodeURIComponent(task.id)}/pdf?round=${round}&build=${key}`, ...(errors?.length ? { errors } : {}) });
    }
    const pdf = request.query.build !== undefined
      ? await paperBuildPdf(connectReview, project.path, task.name, round, request.query.build, side)
      : request.query.retained === '1' && side === 'after'
      ? await retainedPaperPdf(connectReview, project.path, task.name, round)
      : await fullPaperPdf(connectReview, project.path, task.name, round, side);
    const filename = `papilot-${task.name}-r${round}-${side}.pdf`;
    return reply.type('application/pdf').header('Content-Disposition', `${request.query.download === '1' ? 'attachment' : 'inline'}; filename="${filename}"`).sendFile(path.basename(pdf), path.dirname(pdf), PDF_SEND_OPTIONS);
  });
  app.post<{ Params: { id: string } }>('/api/tasks/:id/messages', { ...task, bodyLimit: 64 * 1024 * 1024 }, async request => {
    const b = request.body as any, task = store.task(request.params.id), feedback = b.feedback === true, name = skillName(b.skill);
    const attachments = attachmentIds(b.attachments), browserResources = parseBrowserResources(b.browserResources);
    if (feedback && (attachments.length || browserResources.length)) throw new Error('Send attachments or browser resources with a message, separately from review feedback.');
    const skill = name ? findSkill(store.project(task.projectId).path, name) : undefined;
    let reviewNotes: NoteSummary[] | undefined;
    const returnedNotes = new Map<string, number>();
    if (b.notes !== undefined) {
      if (!Array.isArray(b.notes) || !b.notes.length || feedback) throw new Error('Select valid review notes.');
      reviewNotes = b.notes.map((note: any) => {
        if (!note || typeof note !== 'object') throw new Error('Select valid review notes.');
        if (note.group !== undefined && !isNoteGroup(note.group)) throw new Error('Invalid annotation group.');
        if (note.kind !== undefined && !isMarkKind(note.kind)) throw new Error('Invalid kind of mark.');
        // Review marks carry the same actions and quick-note labels as manuscript annotations.
        const stamp = note.stamp === undefined ? '' : string(note.stamp, 'Quick note name', 40).replace(/[·\n]/g, ' ').trim();
        const comment = note.group || note.kind === 'delete' ? optional(note.comment, 'Note') : string(note.comment, 'Note');
        let noteId = note.id, groupInstruction: string | undefined;
        if (note.returnedFrom) {
          const original = string(note.returnedFrom.original, 'Note ID', 100);
          if (!Number.isSafeInteger(note.returnedFrom.createdAt)) throw new Error('Select valid review notes.');
          noteId = returnedAnnotationId(task.id, original);
          const copy = store.findAnnotation(task.projectId, noteId);
          if (!copy) throw new Error('Select valid review notes.');
          groupInstruction = copy.groupInstruction;
          returnedNotes.set(noteId, note.returnedFrom.createdAt);
        }
        const anchor = note.anchor;
        if (anchor && (!Array.isArray(anchor.sources) || (anchor.round !== undefined && (!Number.isSafeInteger(anchor.round) || anchor.round < 1 || anchor.round > (task.review?.round || 0))))) throw new Error('Invalid note location.');
        const sources = anchor?.sources.map((source: any) => {
          if (!source || !Array.isArray(source.lines) || source.lines.length !== 2 || !source.lines.every((line: unknown) => Number.isSafeInteger(line) && Number(line) >= 1) || source.lines[1] < source.lines[0]) throw new Error('Invalid note location.');
          return { file: string(source.file, 'Source file', 4096), lines: source.lines as [number, number] };
        });
        const paper = note.paper === undefined ? undefined : notePaper(note.paper, task.review?.round || 0);
        const chat = note.chat === undefined ? undefined : noteChat(note.chat);
        if (paper && chat) throw new Error('Invalid note location.');
        return { ...(groupInstruction ? { context: ['Color group instruction: ' + groupInstruction] } : {}), ...(paper ? { paper } : {}), ...(chat ? { chat } : {}), ...(noteId ? { id: string(noteId, 'Note ID', 100) } : {}), where: string(note.where, 'Note location'), quote: optional(note.quote, 'PDF text'), comment, ...(note.group ? { group: note.group } : {}), ...(note.kind ? { kind: note.kind } : {}), ...(stamp ? { stamp } : {}), ...(anchor ? { anchor: { sources, ...(anchor.round ? { round: anchor.round } : {}) } } : {}) };
      });
    }
    const enqueueOrigin = workspace.enqueueContext(task.id);
    const text = feedback || skill || reviewNotes || attachments.length || browserResources.length ? optional(b.text, 'Revision instructions') : string(b.text, 'Revision instructions');
    // A comment on the task's PDF brings its page as an image, and its source lines.
    if (reviewNotes?.some(note => note.paper)) {
      const project = store.project(task.projectId);
      const pages = await withNotePages(reviewNotes, {
        pdf: async paper => paper.round ? (paper.side === 'before' ? fullPaperPdf(connectReview, project.path, task.name, paper.round, 'before') : retainedPaperPdf(connectReview, project.path, task.name, paper.round)) : paper.key ? manuscripts.compiled(task.projectId, paper.key).pdf : paper.build ? manuscripts.buildPdf(project.path, paper.build) : null,
        locate: async (paper, quote) => {
          const rect: [number, number, number, number] = [Math.min(...paper.rects.map(r => r[0])), Math.min(...paper.rects.map(r => r[1])), Math.max(...paper.rects.map(r => r[2])), Math.max(...paper.rects.map(r => r[3]))];
          if (paper.round) {
            const build = await fullPaperSource(connectReview, project.path, task.name, paper.round, paper.side ?? 'after');
            const located = await manuscripts.locateBuild(build, paper.page, rect, paper.rects, quote, task.worktree ?? undefined);
            if (located?.source) return { file: located.source.file, lines: located.source.lines };
            if (located?.compiled) return { compiled: { file: located.compiled.file, lines: located.compiled.lines } };
            return null;
          }
          if (!paper.key || !task.worktree) return null;
          const located = await manuscripts.locateShown(task.projectId, paper.key, paper.page, rect, paper.rects, quote, task.worktree);
          return located?.source ? { file: located.source.file, lines: located.source.lines } : null;
        },
        render: (pdf, page, rects) => manuscripts.notePage(pdf, page, rects),
        attach: async (name, png) => (await workspace.attachments.upload(task.projectId, name, png)).id,
      }, Infinity);
      reviewNotes = pages.notes; attachments.push(...pages.attachments);
    }
    let dispatch: FollowUpBehavior | undefined;
    if (b.dispatch !== undefined) {
      if (b.dispatch !== 'queue' && b.dispatch !== 'steer') throw new Error('Invalid dispatch mode.');
      dispatch = b.dispatch;
    }
    const requestKey = string(b.requestKey, 'Request ID', 100);
    const existingRun = Boolean(store.runByKey(requestKey));
    const result = await workspace.enqueue(task.id, text, requestKey, true, { skill, feedback, reviewNotes, attachments, browserResources, returnedNotes, dispatch, origin: enqueueOrigin });
    if (!existingRun && !feedback && text.trim()) inputHistory.record(text);
    return result;
  });
  app.patch<{ Params: { id: string; runId: string } }>('/api/tasks/:id/queue/:runId', task, request => {
    if (!request.body || typeof request.body !== 'object' || Array.isArray(request.body)) {
      throw new Error('Enter revision instructions.');
    }
    const b = request.body as Record<string, unknown>;
    if (typeof b.text !== 'string' || b.text.length > 200_000 || b.text.includes('\0')) {
      throw new Error('Enter revision instructions.');
    }
    const run = workspace.editQueuedRun(request.params.id, request.params.runId, b.text);
    return { ok: true, run };
  });
  app.post<{ Params: { id: string; runId: string } }>('/api/tasks/:id/queue/:runId/reorder', task, request => {
    const b = request.body && typeof request.body === 'object' && !Array.isArray(request.body)
      ? (request.body as Record<string, unknown>)
      : {};
    if (b.direction !== undefined) {
      if (b.direction !== 'up' && b.direction !== 'down') throw new Error('Choose a valid reorder direction.');
      return { ok: true, queuedRuns: workspace.reorderQueuedRun(request.params.id, request.params.runId, { direction: b.direction }) };
    }
    if ('beforeRunId' in b) {
      if (b.beforeRunId !== null && typeof b.beforeRunId !== 'string') throw new Error('Choose a valid target queued message.');
      return { ok: true, queuedRuns: workspace.reorderQueuedRun(request.params.id, request.params.runId, { beforeRunId: b.beforeRunId }) };
    }
    throw new Error('Specify how to reorder this queued message.');
  });
  app.post<{ Params: { id: string; runId: string } }>('/api/tasks/:id/queue/:runId/promote', task, request => {
    return workspace.promoteQueuedRun(request.params.id, request.params.runId);
  });
  app.delete<{ Params: { id: string; runId: string } }>('/api/tasks/:id/queue/:runId', task, request => {
    return workspace.deleteQueuedRun(request.params.id, request.params.runId);
  });
  app.get<{ Params: { id: string } }>('/api/tasks/:id/manual-prompt', task, request => workspace.manualPrompt(request.params.id));
  app.post<{ Params: { id: string } }>('/api/tasks/:id/manual-github-sync', task, request => {
    const current = store.task(request.params.id);
    const b = (request.body || {}) as Record<string, unknown>;
    const remote = b.remote === undefined ? undefined : string(b.remote, 'Git remote', 100);
    return serialGit(current.projectId, () => workspace.syncManualGithub(current.id, remote));
  });
  app.post<{ Params: { id: string } }>('/api/tasks/:id/manual-reply', { ...task, bodyLimit: 4 * 1024 * 1024 }, request => {
    const b = (request.body || {}) as Record<string, unknown>;
    const reply = string(b.reply, 'ChatGPT Pro reply', 2_000_000);
    const requestKey = b.requestKey === undefined ? undefined : string(b.requestKey, 'Request ID', 100);
    let executor: import('../shared.ts').HelperChoice | undefined;
    if (b.executor !== undefined && b.executor !== null) {
      const raw = b.executor as Record<string, unknown>;
      if (typeof raw !== 'object' || !isAgentId(raw.agent) || raw.agent === 'collaboration' || isManualAgent(raw.agent)) {
        throw new Error('Choose a local agent to apply ChatGPT Pro’s suggestions.');
      }
      if ((raw.model !== undefined && raw.model !== null && typeof raw.model !== 'string') || (raw.effort !== undefined && raw.effort !== null && typeof raw.effort !== 'string')) {
        throw new Error('Choose a model and reasoning effort.');
      }
      executor = {
        agent: raw.agent,
        ...(typeof raw.model === 'string' && raw.model ? { model: raw.model } : {}),
        ...(typeof raw.effort === 'string' && raw.effort ? { effort: raw.effort } : {}),
      };
    }
    return workspace.submitManualReply(request.params.id, reply, requestKey, executor);
  });
  // Applying writes the manuscript only once its delivery is complete: not
  // for a confirmation, a merge suggestion, a pending delivery or a branch.
  const delivered = (delivery: Task['delivery']) => Boolean(delivery && !delivery.pending && delivery.mode !== 'branch');
  app.post<{ Params: { id: string } }>('/api/tasks/:id/apply', task, async request => {
    const task = store.task(request.params.id), b = (request.body || {}) as any;
    if (b.mode !== undefined && b.mode !== 'workspace' && b.mode !== 'commit') throw new Error('Invalid save action.');
    const retryCommit = b.message === undefined && task.delivery?.mode === 'commit' && task.delivery.pending;
    // The conflict-resolution agent chosen in Settings → Git, for a merge suggestion.
    const conflict = b.conflictAgent;
    if (conflict !== undefined && (!conflict || typeof conflict !== 'object' || !isAgentId(conflict.agent) || isManualAgent(conflict.agent))) throw new Error('Choose a supported agent.');
    const mergeAgent = conflict ? { agent: agent(conflict.agent), ...helperModelSettings(conflict) } : undefined;
    const result = await serialGit(task.projectId, () => workspace.applyTask(task.id, b.keepCurrent === true, b.mode === 'commit' ? { message: retryCommit ? undefined : string(b.message, 'Commit message', 5000), ...(b.confirmation ? { confirmation: string(b.confirmation, 'Commit confirmation', 100) } : {}) } : undefined, mergeAgent, () => documentSync.syncNow(task.projectId)));
    if (delivered(result.delivery)) refreshManuscript(task.projectId);
    // Applied without a commit message, the task still offers what Papilot noticed.
    workspace.learnOnSave(task.id);
    return result;
  });
  app.post<{ Params: { id: string } }>('/api/tasks/:id/commit-message', task, request => {
    const task = store.task(request.params.id), b = (request.body || {}) as Record<string, unknown>;
    if (b.agent !== undefined && !isAgentId(b.agent)) throw new Error('Invalid agent.');
    const inheritedAgent = isManualAgent(task.agent) ? task.manualExecutor?.agent : task.agent;
    const inheritedModel = isManualAgent(task.agent) ? task.manualExecutor?.model || undefined : task.model || undefined;
    const inheritedEffort = isManualAgent(task.agent) ? task.manualExecutor?.effort || undefined : task.effort || undefined;
    const settings = helperModelSettings({ ...(b.agent === undefined ? { model: inheritedModel, effort: inheritedEffort, serviceTier: isManualAgent(task.agent) ? undefined : task.serviceTier } : {}), ...b });
    const inheritedSpeed = b.agent === undefined && b.serviceTier === undefined && Boolean(settings.serviceTier);
    return workspace.commitMessage(task.projectId, task.review?.files || [], { taskId: task.id, agent: b.agent === undefined ? inheritedAgent : agent(b.agent), ...settings, ...(inheritedSpeed ? { inheritedSpeed } : {}), fresh: b.fresh === true, language: commitMessageLanguage(b.language) });
  });
  app.post<{ Params: { id: string } }>('/api/tasks/:id/permissions', task, request => workspace.updateTaskPermissions(request.params.id, (request.body as any)?.permissions));
  app.post<{ Params: { id: string } }>('/api/tasks/:id/model', task, request => {
    const b = (request.body || {}) as Record<string, unknown>;
    if (Object.keys(b).some(key => !['model', 'effort', 'serviceTier'].includes(key))) throw new Error('Only the model and its settings can be changed.');
    if (b.model !== undefined && (typeof b.model !== 'string' || b.model.length > 200)) throw new Error('Invalid model.');
    if (b.effort !== undefined && b.effort !== '' && !effort(b.effort)) throw new Error('Invalid reasoning effort.');
    return workspace.updateTaskModel(request.params.id, { ...(b.model !== undefined ? { model: b.model as string } : {}), ...(b.effort !== undefined ? { effort: b.effort as string } : {}), ...(b.serviceTier !== undefined ? { serviceTier: string(b.serviceTier, 'Service tier', 64) } : {}) });
  });
  app.post<{ Params: { id: string } }>('/api/tasks/:id/rename', task, request => workspace.renameTask(request.params.id, string((request.body as any).title, 'Task title', 120)));
  app.post<{ Params: { id: string } }>('/api/tasks/:id/title', task, request => workspace.requestTaskTitle(request.params.id));
  app.post<{ Params: { id: string }; Body: { pinned?: unknown } }>('/api/tasks/:id/pin', task, request => {
    const pinned = request.body?.pinned;
    if (typeof pinned !== 'boolean') throw new Error('Invalid task pin state.');
    store.setTaskPinned(request.params.id, pinned);
    return { pinned };
  });
  app.post<{ Params: { id: string } }>('/api/tasks/:id/archive', task, request => {
    const current = store.findTask(request.params.id), wasArchived = Boolean(current?.archivedAt);
    const archived = (request.body as any)?.archived;
    const result = workspace.archiveTask(request.params.id, archived, (request.body as any)?.finished === true);
    if (current) {
      const nowArchived = Boolean(result?.archivedAt);
      try {
        const projectPath = store.project(current.projectId).path;
        if (!wasArchived && nowArchived) {
          forgetTaskWarmup(current.projectId, current.name);
          cancelTaskSpeculations(app, projectPath, current.name);
        } else if (wasArchived && !nowArchived && result.status === 'reviewing' && result.mode !== 'review' && result.mode !== 'citations'
          && !taskFinished(result) && Number.isSafeInteger(result.review?.round) && (result.review?.round ?? 0) >= 1 && fs.existsSync(projectPath)) {
          forgetTaskWarmup(current.projectId, result.name);
          const round = result.review!.round!, key = warmRoundKey(current.projectId, result.name, round);
          const epoch = warmInvalidationSeq;
          void speculateRound(connectReview, projectPath, result.name, round, ['after', 'before'], app, { ifIdle: true, priority: 'warmup' }).then(outcome => {
            if (appClosed || isWarmStale(current.projectId, result.name, key, epoch)) return;
            if (outcome === 'done') markRoundWarmed(key);
            else if (outcome === 'busy') {
              registerWarmProject(current.projectId);
              warmAgain = true;
              void drainWarmup();
            } else {
              const retry = recordWarmRetry(key);
              registerWarmProject(current.projectId);
              if (retry.attempts < MAX_WARM_ATTEMPTS) scheduleWarmDrain(retry.retryAt - Date.now());
            }
          });
        }
      } catch { /* The project is gone. */ }
    }
    return result;
  });
  app.post<{ Params: { id: string } }>('/api/tasks/:id/interrupt', task, request => workspace.interrupt(request.params.id).then(() => ({ ok: true })));
  app.post<{ Params: { id: string } }>('/api/tasks/:id/workers/stop', task, request => { workspace.stopWorker(request.params.id, string((request.body as any)?.item, 'Worker')); return { ok: true }; });
  // Deleting a task that is already gone succeeds, so a lost response can be retried; a hidden one answers the same.
  // A page an agent looked at, as the chat shows it with that tool call.
  app.get<{ Params: { id: string; file: string } }>('/api/tasks/:id/pages/:file', task, (request, reply) => {
    const dir = pageViewDir(store.task(request.params.id).id), file = request.params.file;
    if (!/^[\w-]{1,100}-\d\.png$/.test(file) || !fs.existsSync(path.join(dir, file))) return reply.code(404).send({ error: 'This page is no longer available.' });
    return reply.type('image/png').header('Cache-Control', 'private, max-age=31536000, immutable').sendFile(file, dir, { cacheControl: false });
  });
  app.post<{ Params: { id: string } }>('/api/tasks/:id/delete', { config: { resource: { task: 'id' } } }, async request => {
    if ((request.body as any)?.confirm !== true) throw new Error('Confirm permanent task deletion before continuing.');
    const current = store.findTask(request.params.id);
    let projectPath: string | undefined;
    if (current) {
      try { projectPath = store.project(current.projectId).path; } catch { /* The project is gone. */ }
    }
    const result = await workspace.deleteTask(request.params.id);
    if (current) forgetTaskWarmup(current.projectId, current.name);
    if (current && projectPath) cancelTaskSpeculations(app, projectPath, current.name);
    return result;
  });
  app.post<{ Params: { id: string } }>('/api/tasks/:id/reconcile', task, async request => {
    const task = store.task(request.params.id), pending = task.pendingReview;
    const copies = pending?.returnNotes ?? (pending?.returnNote ? [pending.returnNote] : []);
    const readReturns = copies.map(observeReturn);
    const undo = pending?.route.endsWith('/undo') ? observeReturnUndo(task, String(pending.body.id)) : undefined;
    const result = await workspace.reconcile(task.id);
    const noteReturns = undo?.() ?? readReturns.map(read => read());
    return noteReturns.length ? { ...result, noteReturns } : result;
  });
  app.post<{ Params: { id: string } }>('/api/tasks/:id/publish', task, request => {
    const task = store.task(request.params.id); if (task.preparation || ['running', 'waiting_input', 'building'].includes(task.status)) throw new Error('This task is busy. Wait for it to finish or pause it first.');
    void workspace.publish(task.id); return { ok: true };
  });
  // The manuscript preview compiles each paper's working tree and reports its Git status.
  app.get<{ Params: { id: string }; Querystring: { mode?: string } }>('/api/projects/:id/manuscript', project(), async request => {
    if (request.query.mode) precompiler.setMode(request.params.id, String(request.query.mode));
    warmProjectReviews(request.params.id);
    return manuscript(request.params.id, false, await requestedDocument(request));
  });
  // HTML reading mode: the manuscript converted to flowing HTML+MathML for
  // phones. The state route starts the conversion when needed (the
  // manuscript route usually prewarmed it already); content and assets
  // serve one finished conversion by its source-fingerprint key.
  app.get<{ Params: { id: string }; Querystring: { document?: string; retry?: string; wait?: string } }>('/api/projects/:id/manuscript/html', project(), async (request, reply) => {
    const current = store.project(request.params.id);
    const document = await requestedDocument(request) ?? await manuscripts.document(current.id, current.path);
    if (request.query.wait === '1') {
      if (reply.raw.destroyed || reply.raw.closed) return;
      const controller = new AbortController(), closed = () => controller.abort();
      reply.raw.once('close', closed);
      try { if (document) await htmlReading.waitForBuild(current.id, document, controller.signal); }
      finally { reply.raw.off('close', closed); }
      return reply.header('Cache-Control', 'no-store').send({ recheck: true });
    }
    const state = await htmlReading.state(current.id, current.path, document, request.query.retry === '1');
    if (state.status === 'building') {
      precompiler.interrupt(current.id);
      precompiler.notify(current.id, 'mode');
    }
    return state;
  });
  app.get<{ Params: { id: string }; Querystring: { key?: string } }>('/api/projects/:id/manuscript/html/content', project(), async (request, reply) => {
    const current = store.project(request.params.id);
    const served = await htmlReading.content(current.id, String(request.query.key || ''), current.path);
    if (served === null) throw Object.assign(new Error('That HTML conversion is no longer available. Refresh the paper.'), { statusCode: 404 });
    return reply.type('text/html; charset=utf-8')
      .header('X-Content-Type-Options', 'nosniff')
      // allow-same-origin (without allow-scripts) keeps the frame same-origin
      // so the reader can style it and resize text, while scripts stay off.
      .header('Content-Security-Policy', "default-src 'none'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; font-src 'self' data:; media-src 'self'; sandbox allow-same-origin")
      .header('X-Papilot-Anchors', served.anchored ? '1' : '0')
      // An unanchored copy must not be cached forever: fixing the sources
      // or the anchor index has to be able to replace it under the same key.
      .header('Cache-Control', served.anchored ? 'private, max-age=31536000, immutable' : 'private, no-store')
      .send(served.html);
  });
  app.get<{ Params: { id: string }; Querystring: { key?: string; path?: string } }>('/api/projects/:id/manuscript/html/asset', project(), async (request, reply) => {
    const current = store.project(request.params.id);
    const asset = await htmlReading.asset(current.id, String(request.query.key || ''), String(request.query.path || ''));
    if (!asset) throw Object.assign(new Error('That HTML asset is no longer available. Refresh the paper.'), { statusCode: 404 });
    return reply.type(asset.mime)
      .header('X-Content-Type-Options', 'nosniff')
      .header('Content-Security-Policy', "default-src 'none'; sandbox")
      .header('Cache-Control', 'private, max-age=31536000, immutable')
      .send(asset.body);
  });
  const CHANGE_ACTIONS: Record<string, ChangeAction> = { accept: 'stage', unstage: 'unstage', reject: 'revert' };
  type ChangeTarget = { id: string; name: string; path: string };
  function recordChangeActivity(project: ChangeTarget, action: ChangeAction, applied: { base: string; signatures: string[]; revertId?: string }, result: unknown) {
    if (action === 'stage') {
      for (const sig of applied.signatures) {
        store.recordActivity({
          key: `decision:changes:${project.id}:${applied.base}:${sig}`,
          at: Date.now(),
          kind: 'review_decision',
          projectId: project.id,
          data: { action: 'accept', count: 1, source: 'changes', projectName: project.name },
        }, true);
      }
    } else if (action === 'unstage') {
      for (const sig of applied.signatures) store.clearActivity(`decision:changes:${project.id}:${applied.base}:${sig}`);
    } else if (action === 'revert') {
      // The revert keeps the acceptances it removes, to restore them if it is undone.
      const base = applied.base;
      const restores = applied.signatures.flatMap(sig => store.clearActivity(`decision:changes:${project.id}:${base}:${sig}`) ?? []);
      store.recordActivity({
        key: `decision:changes:${project.id}:${String(applied.revertId || (result as any)?.undo?.id || randomUUID())}`,
        at: Date.now(),
        kind: 'review_decision',
        projectId: project.id,
        data: { action: 'reject', count: Math.max(1, applied.signatures.length), source: 'changes', projectName: project.name, ...(restores.length ? { restores } : {}) },
      });
    }
  }
  async function decideProjectChanges(project: ChangeTarget, service: Changes, action: ChangeAction, round: number, ids: string[]) {
    let applied: { base: string; signatures: string[]; revertId?: string } | undefined;
    const act = async () => {
      const result = await service.act(project.id, project.path, options.csrf, action, round, ids, info => { applied = info; });
      if (applied) recordChangeActivity(project, action, applied, result);
      return result;
    };
    return serialGit(project.id, () => action === 'revert' ? workspace.exclusiveCommit(project.id, () => withDocumentSync(project.id, act)) : act());
  }
  async function undoProjectChanges(project: ChangeTarget, service: Changes, id: string, source: boolean) {
    return serialGit(project.id, () => workspace.exclusiveCommit(project.id, () => withDocumentSync(project.id, async () => {
      const result = await service.undo(project.id, project.path, options.csrf, id, source);
      const key = `decision:changes:${project.id}:${id}`, revert = store.activityEvent(key);
      store.undoActivity(key);
      // Undoing a revert stages its changes again, and with them their acceptances.
      for (const event of Array.isArray(revert?.data.restores) ? revert.data.restores as ActivityEventRow[] : []) {
        store.recordActivity({ key: event.key, at: event.at, kind: event.kind, projectId: event.projectId, taskId: event.taskId, agent: event.agent, model: event.model, data: event.data }, true);
      }
      return result;
    })));
  }
  // The uncommitted changes for the HTML reading view: the same units and
  // decisions as the PDF comparison, read and decided from source alone
  // so HTML never waits on either version compiling. Both modes resolve the
  // same shared Changes service and record the same review activity.
  app.get<{ Params: { id: string }; Querystring: { document?: string } }>('/api/projects/:id/manuscript/html/changes', project(), async request => {
    const current = store.project(request.params.id);
    return (await requestedChanges({ params: { projectId: current.id }, query: request.query })).sourceState(current.id, current.path);
  });
  app.post<{ Params: { id: string }; Querystring: { document?: string } }>('/api/projects/:id/manuscript/html/changes/decide', project(), async request => {
    const current = store.project(request.params.id), b = request.body as any;
    const action = CHANGE_ACTIONS[String(b?.action)];
    if (!action) throw new Error('Choose stage, unstage or revert.');
    const ids = Array.isArray(b.changes) ? b.changes.filter((id: unknown): id is string => typeof id === 'string') : [];
    return decideProjectChanges(current, await requestedChanges({ params: { projectId: current.id }, query: request.query }), action, 0, ids);
  });
  app.post<{ Params: { id: string }; Querystring: { document?: string } }>('/api/projects/:id/manuscript/html/changes/undo', project(), async request => {
    const current = store.project(request.params.id), id = string((request.body as any)?.id, 'Revert ID', 80);
    return undoProjectChanges(current, await requestedChanges({ params: { projectId: current.id }, query: request.query }), id, true);
  });
  app.get<{ Params: { id: string } }>('/api/projects/:id/git', project(), request => gitStatus(store.project(request.params.id).path));
  // The paper's library: every bibliography entry, its problems, its online
  // check and its PDF. Online, missing PDFs are looked for; Zotero's are
  // used unless the author turned that off in Settings.
  type LibraryQuery = { online?: string; retry?: string; poll?: string };
  const libraryOptions = (query: LibraryQuery) => ({ online: query.online === '1', zotero: papers().useZotero(), start: false, retry: query.retry === '1', poll: query.poll === '1', checker: options.referenceChecker });
  // The Zotero libraries PDFs come from, for every paper: the one on this
  // host and the author's account, whose API key never leaves the server.
  app.get<{ Querystring: { sync?: string } }>('/api/library/zotero', request => papers().zoteroStatus(request.query.sync === '1'));
  app.post('/api/library/zotero/account', async request => {
    const key = (request.body as { key?: unknown } | null)?.key;
    if (typeof key !== 'string') throw Object.assign(new Error('Zotero does not accept this key. Check it and try again.'), { statusCode: 400 });
    await papers().connectZotero(key);
    return papers().zoteroStatus();
  });
  app.post('/api/library/zotero/account/remove', () => { papers().disconnectZotero(); return papers().zoteroStatus(); });
  app.post('/api/library/zotero/location', request => {
    const dataDir = (request.body as { dataDir?: unknown } | null)?.dataDir;
    if (dataDir !== null && (typeof dataDir !== 'string' || !dataDir.trim())) throw Object.assign(new Error('Choose Zotero\'s data directory, the folder with zotero.sqlite and storage.'), { statusCode: 400 });
    papers().setZoteroDir(dataDir);
    return papers().zoteroStatus();
  });
  app.post('/api/library/zotero/use', request => {
    const use = (request.body as { use?: unknown } | null)?.use;
    if (typeof use !== 'boolean') throw Object.assign(new Error('Choose whether to use PDFs from Zotero.'), { statusCode: 400 });
    papers().setUseZotero(use);
    return papers().zoteroStatus();
  });
  // OpenAlex API key and daily budget, kept on the server for higher lookup
  // limits and OpenAlex Content API cached open-access PDFs.
  app.get<{ Querystring: { refresh?: string } }>('/api/library/openalex', request => papers().openalexStatus(request.query.refresh === '1'));
  app.post('/api/library/openalex/key', async request => {
    const key = (request.body as { key?: unknown } | null)?.key;
    if (typeof key !== 'string') throw Object.assign(new Error('OpenAlex does not accept this key. Check it and try again.'), { statusCode: 400 });
    return papers().connectOpenAlex(key);
  });
  app.post('/api/library/openalex/key/remove', () => papers().disconnectOpenAlex());
  // Citation checks are tasks of their own (Workspace.createCitationCheck):
  // each runs the model the author chose over the paper's citations, or its
  // uncited sentences, records what it finds as its own, and shows it in the
  // paper's PDF only when the author turns that on.
  const quickChecks = new QuickCitationChecks(papers, request => workspace.quickReply(request));
  app.addHook('onClose', async () => quickChecks.stopAll());
  workspace.runCitationCheck = task => {
    const root = store.project(task.projectId).path;
    quickChecks.start(task.id, {
      projectId: task.projectId, task: task.id, choice: task.agent ? { agent: task.agent, model: task.model, effort: task.effort } : undefined,
      citations: () => citations(root, papers()), checks: () => citationChecks(root), suggestions: () => citationSuggestions(root),
      onState: state => {
        const current = store.findTask(task.id);
        if (!current || current.mode !== 'citations') return;
        store.updateTask(task.id, { citationCheck: { ...current.citationCheck!, state }, status: state.running ? 'running' : state.error ? 'failed' : 'idle', error: state.running ? null : state.error });
      },
    });
  };
  workspace.forgetCitationCheck = task => {
    const root = store.project(task.projectId).path;
    void citationChecks(root).then(checks => checks.removeTask(task.id));
    void citationSuggestions(root).then(suggestions => suggestions.removeTask(task.id));
  };
  app.post('/api/citation-checks', request => {
    const b = (request.body || {}) as Record<string, unknown>;
    if (b.agent !== undefined && !isAgentId(b.agent)) throw Object.assign(new Error('Unknown agent.'), { statusCode: 400 });
    const task = workspace.createCitationCheck({ id: string(b.id, 'Task ID', 64), projectId: string(b.projectId, 'Paper ID', 64), agent: b.agent as AgentId | undefined, model: typeof b.model === 'string' ? b.model : null, effort: typeof b.effort === 'string' ? b.effort : null });
    if (typeof b.title === 'string' && b.title.trim() && task.titleSource === 'prompt') return store.updateTask(task.id, { title: b.title.trim().slice(0, 120) });
    return task;
  });
  app.post<{ Params: { id: string } }>('/api/tasks/:id/citations/stop', task, request => { quickChecks.stop(request.params.id); return store.task(request.params.id); });
  app.post<{ Params: { id: string } }>('/api/tasks/:id/citations/rerun', task, request => {
    const b = (request.body || {}) as Record<string, unknown>;
    if (b.agent !== undefined && !isAgentId(b.agent)) throw Object.assign(new Error('Unknown agent.'), { statusCode: 400 });
    return workspace.rerunCitationCheck(request.params.id, b.agent ? { agent: b.agent as AgentId, model: typeof b.model === 'string' ? b.model : null, effort: typeof b.effort === 'string' ? b.effort : null } : undefined);
  });
  app.post<{ Params: { id: string } }>('/api/tasks/:id/citations/show', task, request => {
    const show = (request.body as { show?: unknown } | null)?.show, current = store.task(request.params.id);
    if (typeof show !== 'boolean' || current.mode !== 'citations') throw Object.assign(new Error('Choose whether the paper shows this check.'), { statusCode: 400 });
    return store.updateTask(current.id, { citationCheck: { ...current.citationCheck!, show } });
  });
  app.get<{ Params: { id: string }; Querystring: LibraryQuery }>('/api/projects/:id/library', project(), async request => {
    const root = store.project(request.params.id).path;
    return libraryReport(root, libraryOptions(request.query), papers());
  });
  app.post<{ Params: { id: string } }>('/api/projects/:id/library/find', project(), async request => {
    const raw = request.body;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw Object.assign(new Error('Invalid library lookup request.'), { statusCode: 400 });
    }
    const body = raw as { entry?: unknown; retry?: unknown; online?: unknown };
    let entry: string | undefined;
    if (body.entry !== undefined) {
      if (typeof body.entry !== 'string' || !body.entry.trim()) {
        throw Object.assign(new Error('Invalid library lookup request.'), { statusCode: 400 });
      }
      entry = body.entry.trim();
    }
    if (body.retry !== undefined && typeof body.retry !== 'boolean') {
      throw Object.assign(new Error('Invalid library lookup request.'), { statusCode: 400 });
    }
    if (body.online !== undefined && typeof body.online !== 'boolean') {
      throw Object.assign(new Error('Invalid library lookup request.'), { statusCode: 400 });
    }
    const retry = body.retry === true;
    const online = body.online ?? true;
    const root = store.project(request.params.id).path;
    return libraryReport(root, { online, zotero: papers().useZotero(), start: true, entry, retry, checker: options.referenceChecker }, papers());
  });
  // The checked citations of the paper's PDF named by key, as marks beside
  // their sentences. The PDF's lines are read once per build and kept; the
  // marks are worked out again only when the findings change.
  const evidence = new Map<string, { text: Promise<{ snapshot: ReviewSnapshot; text: ReturnType<typeof pdfText> }>; findings?: string; marks?: EvidenceMark[] }>();
  app.get<{ Params: { id: string }; Querystring: { key?: string } }>('/api/projects/:id/manuscript/evidence', project(), async request => {
    const project = store.project(request.params.id), key = String(request.query.key || ''), shelf = papers();
    // Only the checks the author chose to show in the paper.
    const checks = store.tasks().filter(item => item.projectId === project.id && item.mode === 'citations'), shown = new Set(checks.filter(item => item.citationCheck?.show).map(item => item.id));
    const running = checks.some(item => shown.has(item.id) && item.status === 'running');
    const all = await citations(project.path, shelf), entries = all.entries;
    const sentences = all.sentences.map(sentence => ({ ...sentence, findings: Object.fromEntries(Object.entries(sentence.findings).filter(([, finding]) => finding.task && shown.has(finding.task))) }));
    const checked = sentences.filter(sentence => sentence.keys.some(item => sentence.findings[item] && !sentence.findings[item].stale));
    const suggestions = (await currentSuggestions(project.path, all.uncited, key => { const input = entries.find(entry => entry.key === key); return (input && shelf.pdfOf(input)?.hash) ?? null; })).filter(item => item.task && shown.has(item.task));
    if (!key || (!checked.length && !suggestions.length)) return { key, marks: [], running };
    const id = `${project.id}:${key}`;
    let cached = evidence.get(id);
    if (!cached) {
      const text = manuscripts.pdfLines(project.id, project.path, key).then(snapshot => ({ snapshot, text: pdfText(snapshot) }));
      evidence.set(id, cached = { text });
      for (const old of [...evidence.keys()].slice(0, -4)) evidence.delete(old);
      text.catch(() => { if (evidence.get(id)?.text === text) evidence.delete(id); });
    }
    const { snapshot, text } = await cached.text, findings = JSON.stringify([checked.map(sentence => [sentence.id, sentence.findings]), suggestions.map(item => [item.id, item.key, item.checkedAt])]);
    if (cached.findings !== findings) {
      cached.marks = [...evidenceMarks(snapshot, sentences, entries, input => shelf.pdfOf(input)?.hash ?? null, text), ...suggestionMarks(snapshot, suggestions, entries, text)].sort((a, b) => a.page - b.page || a.rects[0][1] - b.rects[0][1]);
      cached.findings = findings;
    }
    return { key, marks: cached.marks!, running };
  });
  // A suggestion the author does not want is not shown or made again for that sentence.
  app.post<{ Params: { id: string }; Querystring: LibraryQuery }>('/api/projects/:id/citations/suggestions/dismiss', project(), async request => {
    const id = (request.body as { id?: unknown } | null)?.id;
    if (typeof id !== 'string' || !id) throw Object.assign(new Error('Choose a suggestion to dismiss.'), { statusCode: 400 });
    const root = store.project(request.params.id).path;
    (await citationSuggestions(root)).dismiss(id);
    return libraryReport(root, libraryOptions(request.query), papers());
  });
  app.post<{ Params: { id: string }; Querystring: LibraryQuery }>('/api/projects/:id/references/confirm', project(), async request => {
    const b = request.body as any;
    if (typeof b?.id !== 'string' || typeof b?.confirmed !== 'boolean') throw new Error('Choose an entry to confirm.');
    const root = store.project(request.params.id).path;
    await confirmEntry(root, b.id, b.confirmed);
    return libraryReport(root, libraryOptions(request.query), papers());
  });
  // A finding the author judges otherwise is forgotten; an agent can check again.
  app.post<{ Params: { id: string }; Querystring: LibraryQuery }>('/api/projects/:id/citations/forget', project(), async request => {
    const b = request.body as any;
    if (typeof b?.id !== 'string' || typeof b?.key !== 'string') throw new Error('Choose a citation to forget.');
    const root = store.project(request.params.id).path;
    await forgetFinding(root, b.id, b.key, papers());
    return libraryReport(root, libraryOptions(request.query), papers());
  });
  // A PDF the author adds, to the entry it is dropped on or to the one its
  // first pages name.
  app.register(async uploads => {
    uploads.addContentTypeParser('application/octet-stream', (_request, payload, done) => done(null, payload));
    uploads.post<{ Params: { id: string }; Querystring: { entry?: string } }>('/api/projects/:id/library/pdf', project(), async (request, reply) => {
      if (!request.body || typeof (request.body as NodeJS.ReadableStream).pipe !== 'function') throw new Error('Upload the PDF as binary data.');
      const controller = new AbortController();
      const aborted = () => controller.abort();
      const closed = () => { if (!reply.raw.writableFinished) aborted(); };
      request.raw.on('aborted', aborted);
      reply.raw.on('close', closed);
      if (request.raw.aborted || request.raw.destroyed || (reply.raw.destroyed && !reply.raw.writableFinished)) aborted();
      try {
        const { entries } = await libraryInputs(store.project(request.params.id).path, false);
        controller.signal.throwIfAborted();
        return await papers().addStream(request.body as NodeJS.ReadableStream, entries, request.query.entry || undefined, controller.signal);
      } finally {
        request.raw.off('aborted', aborted);
        reply.raw.off('close', closed);
      }
    });
  });
  app.post<{ Params: { id: string } }>('/api/projects/:id/library/remove', project(), async request => {
    const b = request.body as any;
    if (typeof b?.entry !== 'string') throw new Error('Choose an entry.');
    const { entries } = await libraryInputs(store.project(request.params.id).path, false), input = entries.find(item => item.id === b.entry);
    if (!input) throw Object.assign(new Error('This entry is no longer in the bibliography. Refresh the library.'), { statusCode: 404 });
    papers().remove(input);
    return { ok: true };
  });
  // Words or a phrase in the PDFs of the works the paper cites, as passages
  // with their lines, a page of results at a time. No model is involved.
  app.get<{ Params: { id: string }; Querystring: { q?: string; cursor?: string } }>('/api/projects/:id/library/search', project(), async request => {
    const query = String(request.query.q || '').trim(), shelf = papers();
    if (!query.normalize('NFKC').replace(/\s+/g, '')) return { matches: [], nextCursor: null };
    const { entries } = await libraryInputs(store.project(request.params.id).path, false);
    const works = entries.flatMap(input => { const found = shelf.pdfOf(input); return found ? [{ input, hash: found.hash }] : []; });
    let [work, line] = request.query.cursor ? String(request.query.cursor).split(':').map(Number) : [0, 0];
    if (!Number.isSafeInteger(work) || !Number.isSafeInteger(line) || work < 0 || line < 0) throw Object.assign(new Error('Search again.'), { statusCode: 400 });
    const matches: unknown[] = []; let size = 0;
    for (; work < works.length; work++, line = 0) {
      const snapshot = await shelf.text(works[work].hash);
      if (!snapshot) continue;
      const index = new Map(snapshot.lines.map((item, at) => [item.id, at]));
      const found = searchPaper(snapshot, query, line);
      for (const match of found.matches) {
        const from = index.get(match.start)!, to = index.get(match.end)!;
        // The passage as the PDF prints it: the matched lines and one on each side.
        const around = snapshot.lines.slice(Math.max(0, from - 1), to + 2).filter(item => item.page === snapshot.lines[from].page).map(item => item.text).join(' ').replace(/\s+/g, ' ').trim();
        const item = { entry: works[work].input.id, key: works[work].input.key, hash: works[work].hash, page: match.page, text: around, marks: snapshot.lines.slice(from, to + 1).map(item => ({ page: item.page + 1, rect: item.rect })) };
        // A page of results is bounded by what one response carries, not by the library's size.
        if (matches.length && size > 60000) return { matches, nextCursor: `${work}:${from}` };
        matches.push(item); size += JSON.stringify(item).length;
      }
      if (found.nextCursor !== null) return { matches, nextCursor: `${work}:${found.nextCursor}` };
    }
    return { matches, nextCursor: null };
  });
  // Only PDFs of the paper's own entries are served for it.
  app.get<{ Params: { id: string; hash: string } }>('/api/projects/:id/library/pdfs/:hash', project(), async (request, reply) => {
    const { entries } = await libraryInputs(store.project(request.params.id).path, false), shelf = papers();
    const file = entries.some(input => shelf.pdfOf(input)?.hash === request.params.hash) ? shelf.file(request.params.hash) : null;
    if (!file) throw Object.assign(new Error('This PDF is not in the paper\'s library.'), { statusCode: 404 });
    return reply.type('application/pdf').header('Content-Disposition', 'inline').header('Cache-Control', 'private, max-age=31536000, immutable').sendFile(path.basename(file), path.dirname(file), PDF_SEND_OPTIONS);
  });
  app.get<{ Params: { id: string } }>('/api/projects/:id/git/overview', project(), request => gitOverview(store.project(request.params.id).path, store.tasks().filter(task => task.projectId === request.params.id)));
  app.get<{ Params: { id: string }; Querystring: { before?: string } }>('/api/projects/:id/git/history', project(), request => gitHistory(store.project(request.params.id).path, request.query.before));
  app.get<{ Params: { id: string; hash: string } }>('/api/projects/:id/git/history/:hash', project(), request => gitVersion(store.project(request.params.id).path, request.params.hash));
  app.get<{ Params: { id: string; hash: string }; Querystring: { path?: string } }>('/api/projects/:id/git/history/:hash/diff', project(), request => gitVersionDiff(store.project(request.params.id).path, request.params.hash, string(request.query.path, 'File path', 4096)));
  app.post<{ Params: { id: string; hash: string } }>('/api/projects/:id/git/history/:hash/compare', project(), async (request, reply) => {
    if (reply.raw.destroyed || reply.raw.closed) return;
    const paper = store.project(request.params.id);
    const controller = new AbortController(), closed = () => controller.abort();
    reply.raw.once('close', closed);
    try {
      const version = await versionHash(paper.path, request.params.hash);
      return await manuscripts.compareVersion(paper.id, paper.path, version, await requestedDocument(request), controller.signal);
    } finally { reply.raw.off('close', closed); controller.abort(); }
  });
  app.get<{ Params: { id: string; hash: string }; Querystring: { key?: string } }>('/api/projects/:id/git/history/:hash/manuscript.pdf', project(), (request, reply) => {
    const paper = store.project(request.params.id), pdf = manuscripts.versionPdf(paper.id, paper.path, request.params.hash, String(request.query.key || ''));
    return reply.type('application/pdf').header('Cache-Control', 'private, max-age=31536000, immutable').sendFile(path.basename(pdf), path.dirname(pdf), PDF_SEND_OPTIONS);
  });
  app.post<{ Params: { id: string } }>('/api/projects/:id/git/restore', project(), request => {
    const project = store.project(request.params.id), b = request.body as any;
    const hash = string(b?.hash, 'Version', 64), head = string(b?.head, 'Current version', 64);
    return serialGit(project.id, () => workspace.exclusiveCommit(project.id, () => withDocumentSync(project.id, () => gitRestoreVersion(project.path, hash, head))));
  });
  app.get<{ Params: { id: string }; Querystring: { path?: string; scope?: string } }>('/api/projects/:id/git/diff', project(), request => gitDiff(store.project(request.params.id).path, string(request.query.path, 'File path', 4096), request.query.scope === 'staged' ? 'staged' : request.query.scope === 'unstaged' ? 'unstaged' : 'all'));
  const paths = (value: unknown): string[] => Array.isArray(value) ? value.filter((p: unknown): p is string => typeof p === 'string') : [];
  app.post<{ Params: { id: string } }>('/api/projects/:id/git/commit', project(), request => {
    const project = store.project(request.params.id), b = request.body as any;
    const message = string(b.message, 'Commit message', 5000), chosen = b.staged === true ? null : paths(b.paths);
    let pushError: string | undefined;
    return serialGit(project.id, () => workspace.exclusiveCommit(project.id, async () => {
      const commit = await gitCommit(project.path, message, chosen, b.amend === true);
      store.recordActivity({
        key: `commit:${project.id}:${String((commit as any)?.hash || commit || randomUUID())}`,
        at: Date.now(),
        kind: 'git_commit',
        projectId: project.id,
        data: { projectName: project.name },
      });
      // The commit stands even when the push fails; the author can push again.
      if (b.push === true) try { await gitRemote(project.path, 'push'); } catch (error) { pushError = (error as Error).message; }
      return { commit, git: await gitStatus(project.path), ...(pushError ? { pushError } : {}) };
    }));
  });
  // The Git panel's checkboxes stage or unstage whole files.
  app.post<{ Params: { id: string } }>('/api/projects/:id/git/stage', project(), request => {
    const project = store.project(request.params.id), b = request.body as any;
    return serialGit(project.id, async () => ({ git: await gitStage(project.path, paths(b.paths), b.stage !== false) }));
  });
  // The Git panel confirms before discarding; this cannot be undone.
  app.post<{ Params: { id: string } }>('/api/projects/:id/git/discard', project(), request => {
    const project = store.project(request.params.id), b = request.body as any;
    const selected = paths(b.paths);
    const check = () => {
      if (!documentSync.canDiscard(project, selected, b.revision)) {
        throw Object.assign(new Error('The current version changed. Refresh the history and try again.'), { statusCode: 409 });
      }
    };
    return serialGit(project.id, () => workspace.exclusiveCommit(project.id, () =>
      withDocumentSync(project.id, async () => ({ git: await gitDiscard(project.path, selected, check) }), check)));
  });
  // An agent writes a commit message for the chosen files, or a fresh one
  // instead of the message it already wrote for them; nothing is written.
  app.post<{ Params: { id: string } }>('/api/projects/:id/git/message', project(), request => {
    const b = request.body as any;
    if (b.agent !== undefined && !isAgentId(b.agent)) throw new Error('Invalid agent.');
    return workspace.commitMessage(store.project(request.params.id).id, paths(b.paths), { agent: b.agent === undefined ? undefined : agent(b.agent), ...helperModelSettings(b), fresh: b.fresh === true, staged: b.staged === true, language: commitMessageLanguage(b.language) });
  });
  // A merge in progress is resolved by an agent, committed, or abandoned.
  app.post<{ Params: { id: string } }>('/api/projects/:id/git/resolve', project(), request => {
    const project = store.project(request.params.id), b = request.body as any;
    if (b.agent !== undefined && (!isAgentId(b.agent) || isManualAgent(b.agent))) throw new Error('Choose a supported agent.');
    return serialGit(project.id, () => workspace.resolveConflicts(project.id, { agent: b.agent, ...helperModelSettings(b) }));
  });
  app.post<{ Params: { id: string } }>('/api/projects/:id/git/finish', project(), request => {
    const project = store.project(request.params.id);
    return serialGit(project.id, () => workspace.exclusiveCommit(project.id, async () => {
      const commit = await gitFinishMerge(project.path);
      store.recordActivity({
        key: `commit:${project.id}:${String((commit as any)?.hash || commit || randomUUID())}`,
        at: Date.now(),
        kind: 'git_commit',
        projectId: project.id,
        data: { projectName: project.name },
      });
      return { commit, git: await gitStatus(project.path) };
    }));
  });
  app.post<{ Params: { id: string } }>('/api/projects/:id/git/abort', project(), request => {
    const project = store.project(request.params.id);
    return serialGit(project.id, async () => { await gitAbortMerge(project.path); return { git: await gitStatus(project.path) }; });
  });
  // Chosen untracked build files go into .gitignore by kind.
  app.post<{ Params: { id: string } }>('/api/projects/:id/git/ignore', project(), request => {
    const project = store.project(request.params.id);
    return serialGit(project.id, async () => ({ git: await gitIgnore(project.path, paths((request.body as any).paths)) }));
  });
  app.post<{ Params: { id: string } }>('/api/projects/:id/git/sync', project(), request => {
    const project = store.project(request.params.id);
    return serialGit(project.id, () => workspace.exclusiveCommit(project.id, async () => ({ git: await gitSync(project.path) })));
  });
  app.post<{ Params: { id: string; action: string } }>('/api/projects/:id/git/:action', project(), request => {
    const project = store.project(request.params.id), action = request.params.action;
    if (action !== 'fetch' && action !== 'pull' && action !== 'merge' && action !== 'push') throw Object.assign(new Error('Unknown Git action.'), { statusCode: 404 });
    const work = async () => { await gitRemote(project.path, action); return { git: await gitStatus(project.path) }; };
    // An automatic remote check must not queue local staging/commits behind
    // network waits. Other remote operations can change HEAD or working files.
    return action === 'fetch' ? work() : serialGit(project.id, work);
  });
  app.post<{ Params: { id: string } }>('/api/projects/:id/manuscript', project(), async request => {
    precompiler.interrupt(request.params.id);
    try { return await manuscript(request.params.id, true, await requestedDocument(request)); }
    finally { precompiler.notify(request.params.id, 'compile'); }
  });
  app.post<{ Params: { id: string } }>('/api/projects/:id/changes/retry', project(), async request => {
    const project = store.project(request.params.id);
    const document = await requestedDocument(request);
    precompiler.interrupt(project.id);
    try { await changes.retry(project.id, project.path, options.csrf, document); return { ok: true }; }
    finally { precompiler.notify(project.id, 'compile'); }
  });
  // The file browser: the repository's files, and the root document the
  // paper compiles, which can be any of its root documents.
  const listProjectFiles = async (id: string) => {
    const project = store.project(id);
    const [document, folders] = await Promise.all([manuscripts.document(project.id, project.path), repositoryFolders(project.path)]);
    return { document: document ?? null, files: await repositoryFiles(project.path, document), folders };
  };
  app.get<{ Params: { id: string } }>('/api/projects/:id/files', project(), async request => listProjectFiles(request.params.id));
  app.register(async uploads => {
    await uploads.register(multipart, { preservePath: true, limits: { fileSize: Infinity, files: Infinity, parts: Infinity, fields: 0 } });
    uploads.post<{ Params: { id: string }; Querystring: { dir?: string } }>('/api/projects/:id/files/upload', project(), async (request, reply) => {
      const current = store.project(request.params.id);
      const controller = new AbortController();
      const aborted = () => controller.abort();
      const closed = () => { if (!reply.raw.writableFinished) aborted(); };
      request.raw.on('aborted', aborted);
      reply.raw.on('close', closed);
      if (request.raw.aborted || request.raw.destroyed || (reply.raw.destroyed && !reply.raw.writableFinished)) aborted();
      try {
        const uploaded = await serialGit(current.id, () => workspace.exclusiveCommit(current.id, () => withDocumentSync(current.id, () =>
          uploadRepositoryFiles(current.path, request.files(), request.query.dir, controller.signal))));
        refreshManuscript(current.id);
        return { uploaded, ...(await listProjectFiles(current.id)) };
      } catch (error) {
        // Earlier parts of a multi-file upload may already have landed on disk.
        refreshManuscript(current.id);
        throw error;
      } finally { request.raw.off('aborted', aborted); reply.raw.off('close', closed); }
    });
  });
  app.post<{ Params: { id: string } }>('/api/projects/:id/files/folder', project(), request => {
    const current = store.project(request.params.id);
    return serialGit(current.id, () => workspace.exclusiveCommit(current.id, async () => {
      const folder = await createRepositoryFolder(current.path, (request.body as { path?: unknown } | null)?.path);
      return { path: folder, ...(await listProjectFiles(current.id)) };
    }));
  });
  app.post<{ Params: { id: string } }>('/api/projects/:id/files/rename', project(), request => {
    const current = store.project(request.params.id), b = (request.body || {}) as { from?: unknown; to?: unknown };
    return serialGit(current.id, () => workspace.exclusiveCommit(current.id, async () => {
      const renamed = await renameRepositoryEntry(current.path, b.from, b.to);
      refreshManuscript(current.id);
      return { ...renamed, ...(await listProjectFiles(current.id)) };
    }));
  });
  app.post<{ Params: { id: string } }>('/api/projects/:id/files/delete', project(), request => {
    const current = store.project(request.params.id), b = (request.body || {}) as { path?: unknown };
    return serialGit(current.id, () => workspace.exclusiveCommit(current.id, async () => {
      const removed = await deleteRepositoryEntry(current.path, b.path);
      refreshManuscript(current.id);
      return { path: removed, ...(await listProjectFiles(current.id)) };
    }));
  });
  app.get<{ Params: { id: string }; Querystring: { file?: string; download?: string } }>('/api/projects/:id/files/raw', project(), (request, reply) => {
    const current = store.project(request.params.id);
    const file = readRepositoryRawFile(current.path, request.query.file);
    const disposition = file.inline && request.query.download !== '1' ? 'inline' : 'attachment';
    reply.type(file.mime)
      .header('X-Content-Type-Options', 'nosniff')
      .header('Content-Disposition', `${disposition}; filename="file"; filename*=UTF-8''${encodeURIComponent(file.name).replace(/'/g, '%27')}`);
    if (disposition === 'attachment') reply.header('Content-Security-Policy', "default-src 'none'; sandbox");
    return reply.send(fs.createReadStream(file.abs));
  });
  app.post<{ Params: { id: string } }>('/api/projects/:id/files/reveal', project(), async request => {
    if (!isLocalRequest(request.headers, listener.port)) return { unavailable: true };
    const current = store.project(request.params.id), b = (request.body || {}) as { path?: unknown };
    await revealRepositoryPath(current.path, b.path);
    return { ok: true };
  });
  // One switch at a time per paper, and not during its other Git work: each
  // reads and writes the settings and the documents compiled before.
  app.post<{ Params: { id: string } }>('/api/projects/:id/document', project(), request => serialGit(request.params.id, async () => {
    const project = store.project(request.params.id), previous = await manuscripts.document(project.id, project.path);
    const body = request.body as { main?: unknown; annotation?: unknown } | null;
    let target = body?.main;
    if (body?.annotation !== undefined) {
      const note = store.findAnnotation(project.id, string(body.annotation, 'Note ID', 100));
      // A removed root document's notes already belong to the currently compiled paper.
      const inCurrent = await noteDocumentFilter(project.path, previous);
      if (!note || note.taskId || note.deletedAt !== undefined || isTaskReviewNote(note) || inCurrent(note)) return { document: previous ?? null };
      target = note.document;
    }
    const main = await checkDocument(project.path, target);
    if (previous && main !== previous) {
      // Notes and tasks from before a paper could compile several documents
      // are on the one it compiled until now; the review engine marks its
      // tasks as it starts. A task prepared later takes the engine's record.
      store.transaction(() => {
        for (const note of store.annotations(project.id, true)) if (!note.document) store.saveAnnotation({ ...note, document: previous });
        for (const task of store.tasks()) if (task.projectId === project.id && !task.document) store.updateTask(task.id, { document: previous });
      });
      if (store.tasks().some(task => task.projectId === project.id)) await connectReview(project.path);
    }
    // The settings may name another document than the PDF shown, or already
    // name this one, edited by hand: either way the PDF shown is not its own.
    if (await chooseDocument(project.path, main) || main !== previous) await manuscripts.documentChanged(project.id, project.path, main);
    return { document: main };
  }));
  const isRect = (value: unknown): value is [number, number, number, number] => Array.isArray(value) && value.length === 4 && value.every(v => typeof v === 'number' && v >= 0 && v <= 1) && value[2] > value[0] && value[3] > value[1];
  app.post<{ Params: { id: string } }>('/api/projects/:id/manuscript/anchors', project(), request => {
    const b = (request.body || {}) as any;
    if (!isRect(b.rect) || !Number.isInteger(b.page) || b.page < 0) throw new Error('Select text or mark a region on the page first.');
    return captureAnchor(manuscripts, store, request.params.id, string(b.key, 'Preview key', 64), b.page, b.rect,
      Array.isArray(b.rects) ? b.rects.filter(isRect).slice(0, 200) : [], typeof b.quote === 'string' ? b.quote.slice(0, 20000) : '');
  });
  app.post<{ Params: { id: string } }>('/api/projects/:id/manuscript/anchors/resolve', project(), request => {
    const b = (request.body || {}) as any;
    if (!Array.isArray(b.anchors) || !b.anchors.every((anchor: any) => anchor && typeof anchor.id === 'string' && isSourceAnchor(anchor.source) && Number.isInteger(anchor.near) && anchor.near >= 0)) throw new Error('Invalid line range.');
    return resolveAnchors(manuscripts, store, request.params.id, string(b.key, 'Preview key', 64), b.anchors);
  });
  // Manual LaTeX edits from the PDF, without an agent: the passage under a
  // click as it is on disk now, any lines of a file, a save of those lines
  // (which compiles the manuscript), and where saved lines were printed.
  // A paper synced with Overleaf also says who wrote what there.
  const authored = <T extends SourceFile>(projectId: string, source: T): T => {
    const authors = overleaf.authors(projectId, source.file, source.text);
    return authors.length ? { ...source, authors } : source;
  };
  app.post<{ Params: { id: string } }>('/api/projects/:id/manuscript/source/locate', project(), async request => {
    const project = store.project(request.params.id), b = (request.body || {}) as any;
    if (!isRect(b.rect)) throw new Error('Click the text whose source you want to edit.');
    const rects = Array.isArray(b.rects) ? b.rects.filter(isRect).slice(0, 200) : [];
    const found = await locateSource(manuscripts, project.id, project.path, string(b.key, 'Preview key', 64), Number(b.page), b.rect, rects, typeof b.quote === 'string' ? b.quote.slice(0, 20000) : '');
    return { ...found, source: found.source ? authored(project.id, found.source) : null };
  });
  app.get<{ Params: { id: string }; Querystring: { file?: string } }>('/api/projects/:id/manuscript/source', project(), async request =>
    authored(request.params.id, await readFile(store.project(request.params.id).path, request.query.file)));
  app.post<{ Params: { id: string } }>('/api/projects/:id/manuscript/source', { ...project(), bodyLimit: 64 * 1024 * 1024 }, request => {
    const project = store.project(request.params.id);
    // Like reverting a change: one Git write at a time, never during a commit.
    precompiler.interrupt(project.id);
    return serialGit(project.id, () => workspace.exclusiveCommit(project.id, () => withDocumentSync(project.id, async () => {
      const saved = await saveSource(project.id, project.path, request.body), at = Date.now(), tree = await manuscripts.written(project.id, project.path);
      precompiler.notify(project.id, 'source');
      return { ...saved, source: authored(project.id, saved.source), tree, at };
    })));
  });
  app.get<{ Params: { id: string }; Querystring: { key?: string; file?: string; start?: string; end?: string; near?: string } }>('/api/projects/:id/manuscript/source/place', project(), request => {
    const project = store.project(request.params.id), q = request.query;
    return placeSource(manuscripts, project.id, String(q.key || ''), q.file, q.start, q.end, q.near);
  });
  app.get<{ Params: { id: string }; Querystring: { taskId?: string; document?: string } }>('/api/projects/:id/manuscript/completions', project(), async request => {
    const current = store.project(request.params.id);
    let root = current.path;
    let taskDoc: string | undefined;
    const taskId = request.query.taskId;
    if (taskId) {
      const found = store.task(taskId);
      if (found.projectId !== current.id) throw Object.assign(new Error('Invalid task ID.'), { statusCode: 403 });
      if (!found.worktree || !fs.statSync(found.worktree, { throwIfNoEntry: false })?.isDirectory()) {
        return { bibliography: [], labels: [], macros: [], figures: [], texFiles: [] };
      }
      root = found.worktree;
      taskDoc = found.document;
    }
    const requestedDoc = typeof request.query.document === 'string' && request.query.document.trim()
      ? request.query.document.trim()
      : (taskId ? taskDoc : await manuscripts.document(current.id, root));
    return sourceCompletions(root, requestedDoc ? { document: requestedDoc } : undefined);
  });
  // Notes are not automatically included in prompts. Explicit annotation-management
  // requests can also use the task-scoped paper tools to access manuscript notes.
  const isLines = (value: unknown): value is [number, number] => Array.isArray(value) && value.length === 2 && value.every(v => Number.isInteger(v) && v >= 1) && value[1] >= value[0];
  app.post<{ Params: { id: string } }>('/api/projects/:id/annotations', project(), async request => {
    const project = store.project(request.params.id), b = request.body as any;
    const lines = isLines(b.lines) ? b.lines : undefined;
    // A note made in HTML reading names its source lines directly; they are
    // validated against the paper and the excerpt is read from disk, so the
    // stored note matches a PDF note's shape for the agent edit path.
    let htmlSource = b.source != null ? resolveAnnotationSource(project.path, b.source) : undefined;
    if (!isRect(b.rect) && !lines && !htmlSource) throw new Error('Select text or mark a region on the page first.');
    const initialRect: [number, number, number, number] = htmlSource ? [0, 0, 1, 0.001] : isRect(b.rect) ? b.rect : [0, 0, 1, 0.001];
    const rects = htmlSource ? [] : Array.isArray(b.rects) ? b.rects.filter(isRect) : [];
    if (b.group !== undefined && !isNoteGroup(b.group)) throw new Error('Invalid annotation group.');
    if (b.kind !== undefined && !isMarkKind(b.kind)) throw new Error('Invalid kind of mark.');
    if (b.anchorPrecision !== undefined && !isAnchorPrecision(b.anchorPrecision)) throw new Error('Invalid anchor precision.');
    let anchorPrecision: AnchorPrecision | undefined = b.anchorPrecision;
    // The quote's offsets inside its HTML element, when the client sent a
    // well-formed span; a malformed one is dropped, never an error.
    const textSpan = readTextSpan(b.textSpan);
    const bibNote = anchorPrecision === 'bib';
    // A quick note's name labels its mark; its comment is the instruction.
    const stamp = b.stamp === undefined ? '' : string(b.stamp, 'Quick note name', 40).replace(/[·\n]/g, ' ').trim();
    // A delete mark may name a replacement; with none, the text simply goes.
    const comment = b.group || b.kind === 'delete' ? optional(b.comment, 'Note') : string(b.comment, 'Note'), key = string(b.key, 'Preview key', 64), page = lines || htmlSource ? 0 : Number(b.page);
    if (!Number.isInteger(page) || page < 0) throw new Error('That page is not part of the manuscript.');
    const selected = typeof b.quote === 'string' ? b.quote : '';
    // A bibliography entry has no stamped source lines, so the HTML note
    // arrives anchored to a neighbouring passage. Its entry is looked up
    // in the project's .bib files by the quoted entry, and that replaces
    // the borrowed anchor before the note is saved; an entry found
    // nowhere keeps the borrowed anchor at `quote` precision.
    if (htmlSource && bibNote && !/\.bib$/i.test(htmlSource.file)) {
      const entry = await findBibEntrySource(project.path, selected).catch(() => null);
      if (entry) htmlSource = entry;
      else anchorPrecision = 'quote';
    }
    if (b.comparisonTree !== undefined || b.comparisonDocument !== undefined) {
      await manuscripts.checkComparisonNote(project.id, project.path, key, string(b.comparisonTree, 'Comparison snapshot', 64), string(b.comparisonDocument, 'Compared document', 4096), await requestedDocument(request));
    }
    // A Fast Preview draft is for quick reading only; precise review and
    // annotations are placed on the final full-quality PDF (HTML reading view
    // anchors to source lines and is not a PDF draft).
    if (!lines && !b.htmlSource) manuscripts.assertFinalPdf(project.id, key, 'A Fast Preview draft is not precise enough for notes');
    // The note is saved at once and SyncTeX finds its source afterwards: in a
    // long paper that lookup took seconds, during which the note box spun.
    // Markdown line lookups only read one text file and finish right away.
    const located = htmlSource ? null : manuscripts.locate(project.id, key, page, initialRect, rects, selected, lines);
    // A preview that is gone fails at once and is reported; a slow PDF lookup
    // is not waited for. An HTML note already knows its source.
    const settled = htmlSource
      ? { value: { quote: selected, source: htmlSource } }
      : lines
        ? await located!.then(value => ({ value }), (error: unknown) => ({ error }))
        : await Promise.race([located!.then(value => ({ value }), (error: unknown) => ({ error })), new Promise<null>(resolve => setImmediate(() => resolve(null)))]);
    if (settled && 'error' in settled) throw settled.error;
    const settledRect = settled?.value && 'rect' in settled.value && settled.value.rect ? settled.value.rect : initialRect;
    // The key names a PDF build, or the HTML conversion when no PDF build
    // exists; either way the document is filled when it can be known and
    // omitted when it cannot. A source note never needs the preview itself.
    const document = manuscripts.documentOf(project.id, key) ?? (htmlSource ? htmlReading.documentOf(project.id, key) : undefined);
    const note = store.saveAnnotation({ id: randomUUID(), projectId: project.id, ...(document ? { document } : {}), key, page, rect: settledRect, ...(b.group ? { group: b.group } : {}), ...(b.kind ? { kind: b.kind } : {}), ...(stamp ? { stamp } : {}), ...(textSpan ? { textSpan } : {}), ...(rects.length ? { rects } : {}), comment, quote: settled?.value.quote || selected, source: settled?.value.source ?? null, anchorPrecision: settled ? (settled.value.source ? anchorPrecision ?? 'exact' : 'quote') : anchorPrecision, createdAt: Date.now() });
    store.recordActivity({
      key: `note:${note.id}`,
      at: note.createdAt,
      kind: 'annotation_created',
      projectId: project.id,
      data: { source: 'author', ...(note.group ? { group: note.group } : {}), ...(note.kind ? { markKind: note.kind } : {}), projectName: project.name },
    });
    // The anchor the other mode needs is completed behind the response, and
    // sending the note with a task waits for it through `locating`: an HTML
    // note is placed on the PDF, and a PDF note SyncTeX could not name a
    // source for is searched for by its quote instead of being left bare.
    if (htmlSource) {
      const placing = placeNoteOnPdf(project.id, note, document, project.path, bibNote)
        .then(() => undefined, () => undefined)
        .finally(() => locating.delete(note.id));
      locating.set(note.id, placing);
    } else if (settled && !settled.value.source) {
      const filling = fillNoteSourceByQuote(project.id, project.path, note)
        .then(() => undefined, () => undefined)
        .finally(() => locating.delete(note.id));
      locating.set(note.id, filling);
    } else if (!settled && located) {
      const lookup = located.then(async result => {
        // Keep what the author changed meanwhile; a note moved to a newer PDF
        // was placed there with its own source.
        const current = store.findAnnotation(project.id, note.id);
        if (!current || current.deletedAt !== undefined || current.key !== key || current.taskId) return;
        const nextRect = 'rect' in result && result.rect ? result.rect : current.rect;
        if (result.source) {
          store.saveAnnotation({ ...current, rect: nextRect, quote: result.quote || current.quote, source: result.source, anchorPrecision: anchorPrecision ?? 'exact' });
        } else {
          const saved = store.saveAnnotation({ ...current, rect: nextRect, quote: result.quote || current.quote, source: null, anchorPrecision: 'quote' });
          await fillNoteSourceByQuote(project.id, project.path, saved);
        }
      }).catch(() => undefined).finally(() => locating.delete(note.id));
      locating.set(note.id, lookup);
    }
    return note;
  });
  function editableAnnotation(project: string, id: string) {
    const note = store.annotation(project, id);
    if (isTaskReviewNote(note)) throw new Error('Manage this suggestion in its AI review task, or copy it to the manuscript first.');
    if (workspace.annotationSending(note.id)) throw new Error('This note is being sent. Wait for the task to finish creating.');
    if (note.taskId) throw new Error('This note has already been sent.');
    if (note.deletedAt !== undefined) throw new Error('This note has been deleted. Undo the deletion first.');
    return note;
  }
  const clearResolution = (note: Annotation): Annotation => {
    if (!note.resolution) return note;
    const { resolution: _, ...reopened } = note;
    return reopened;
  };
  app.post<{ Params: { id: string } }>('/api/projects/:id/annotations/regroup', project(), request => {
    const changes = request.body;
    if (!Array.isArray(changes) || !changes.length) throw new Error('Select at least one note.');
    const ids = new Set<string>();
    const edits = changes.map(edit => {
      if (!edit || typeof edit.id !== 'string' || ids.has(edit.id) || !edit.from || (edit.from.group !== null && !isNoteGroup(edit.from.group)))
        throw new Error('Invalid annotation group.');
      ids.add(edit.id);
      const note = editableAnnotation(request.params.id, edit.id);
      const instruction = optional(edit.groupInstruction, 'Group instruction');
      let next = regroupAnnotation(note, edit.group, instruction);
      if (next.groupInstruction !== note.groupInstruction) next = clearResolution(next);
      const target = { group: edit.group, groupInstruction: instruction };
      if (note.createdAt !== edit.createdAt || (!sameAnnotationGroup(note, edit.from) && !sameAnnotationGroup(note, target)))
        throw new Error('A selected PDF note is no longer available. Refresh the manuscript and try again.');
      return { note, next };
    });
    return store.transaction(() => ({ annotations: edits.map(({ note, next }) => next === note ? note : store.saveAnnotation(next)) }));
  });
  app.post<{ Params: { id: string; note: string } }>('/api/projects/:id/annotations/:note', project(), request => {
    const note = editableAnnotation(request.params.id, request.params.note);
    const edit = request.body as { comment?: string; group?: unknown; groupInstruction?: string } | undefined;
    let next = edit?.group === undefined ? note : regroupAnnotation(note, edit.group, optional(edit.groupInstruction, 'Group instruction'));
    if (next.groupInstruction !== note.groupInstruction) next = clearResolution(next);
    if (edit?.group !== undefined && edit.comment === undefined) return store.saveAnnotation(next);
    const readComment = typeof edit?.comment === 'string' && (next.group || next.kind === 'delete' || edit.group === null) ? optional : string;
    const comment = readComment(edit?.comment, 'Note');
    if (comment !== note.comment) next = clearResolution(next);
    return store.saveAnnotation({ ...next, comment });
  });
  app.post<{ Params: { id: string; note: string } }>('/api/projects/:id/annotations/:note/resolve', project(), request => {
    const note = editableAnnotation(request.params.id, request.params.note);
    const body = (request.body || {}) as { note?: unknown; commit?: unknown };
    const summary = typeof body.note === 'string' && body.note.trim() ? body.note.trim().slice(0, 1000) : undefined;
    const commit = typeof body.commit === 'string' && body.commit.trim() ? body.commit.trim().slice(0, 64) : undefined;
    const cached = manuscripts.cachedBuild(request.params.id, note.document);
    const buildKey = cached?.status === 'ready' ? cached.key : null;
    const saved = store.saveAnnotation({
      ...note,
      resolution: { actor: 'user', at: Date.now(), buildKey, ...(commit ? { commit } : {}), ...(summary ? { note: summary } : {}) },
    });
    manuscripts.emit('change');
    return saved;
  });
  app.post<{ Params: { id: string; note: string } }>('/api/projects/:id/annotations/:note/unresolve', project(), request => {
    const note = editableAnnotation(request.params.id, request.params.note);
    const saved = note.resolution ? store.saveAnnotation(clearResolution(note)) : note;
    manuscripts.emit('change');
    return saved;
  });
  app.post<{ Params: { id: string; note: string } }>('/api/projects/:id/annotations/:note/delete', project(), request => {
    const note = store.annotation(request.params.id, request.params.note);
    if (isTaskReviewNote(note)) throw new Error('Manage this suggestion in its AI review task, or copy it to the manuscript first.');
    if (workspace.annotationSending(note.id)) throw new Error('This note is being sent. Wait for the task to finish creating.');
    store.deleteAnnotation(request.params.id, request.params.note); return { ok: true };
  });
  app.post<{ Params: { id: string; note: string } }>('/api/projects/:id/annotations/:note/restore', project(), async request => {
    const note = store.annotation(request.params.id, request.params.note);
    if (isTaskReviewNote(note)) throw new Error('Manage this suggestion in its AI review task, or copy it to the manuscript first.');
    if (workspace.annotationSending(note.id)) throw new Error('This note is being sent. Wait for the task to finish creating.');
    if (note.taskId) throw new Error('This note has already been sent.');
    store.restoreAnnotation(note);
    // Return the original order, including any notes added since the deletion.
    return { annotations: await paperNotes(request.params.id) };
  });
  for (const operation of ['clear', 'undo-clear'] as const) {
    app.post<{ Params: { id: string }; Body: AnnotationBatch }>(`/api/projects/:id/annotations/${operation}`, project(), async request => {
      const id = request.params.id, root = store.project(id).path;
      const { document, batch, ids } = request.body || {};
      if (!Array.isArray(ids) || ids.some(note => typeof note !== 'string' || !note) || !ids.length)
        throw new Error('Select at least one note.');
      if (typeof batch !== 'string' || !/^[A-Za-z0-9_-]{1,80}$/.test(batch) || (document !== null && typeof document !== 'string'))
        throw new Error('Invalid annotation batch.');
      const scope = await paperNoteScope(id);
      if ((scope.document ?? null) !== document || (await manuscripts.document(id, root) ?? null) !== document)
        throw new Error('The manuscript document changed. Open My notes again.');

      const result: AnnotationBatchResult = { changed: [], failed: [], annotations: [] };
      const restoredIds: string[] = [];
      const receiptKey = `annotation-clear:${id}:${batch}`;
      const requested = new Set(ids);
      store.transaction(() => {
        // A retry can arrive after another client restored a note. Record
        // which notes this batch cleared and which its own Undo restored.
        const receipt = store.preference<{ document: string | null; ids: string[]; cleared: string[]; restored?: string[] }>(receiptKey);
        const confirmed = new Set(receipt?.ids);
        if (receipt && (receipt.document !== document || [...requested].some(note => !confirmed.has(note))))
          throw new Error('Invalid annotation batch.');
        const cleared = new Set(receipt?.cleared);
        const restored = new Set(receipt?.restored);
        for (const noteId of requested) {
          try {
            const note = store.annotation(id, noteId);
            if (!scope.includes(note)) throw new Error('Note not found.');
            if (operation === 'clear' && cleared.has(noteId)) {
              if (note.deletedBatch === batch && note.deletedAt !== undefined) result.changed.push(noteId);
              continue;
            }
            if (note.taskId) {
              if (workspace.annotationSending(noteId)) throw new Error('This note is being sent. Wait for the task to finish creating.');
              throw new Error('This note has already been sent.');
            }
            if (operation === 'clear') {
              if (note.deletedAt !== undefined) throw new Error('This note has been deleted. Undo the deletion first.');
              store.saveAnnotation({ ...note, deletedAt: Date.now(), deletedBatch: batch });
              cleared.add(noteId);
            } else {
              if (note.deletedAt !== undefined) {
                if (note.deletedBatch !== batch) throw new Error('Note not found.');
                store.restoreAnnotation(note);
                restored.add(noteId);
              }
              if (restored.has(noteId)) restoredIds.push(noteId);
            }
            result.changed.push(noteId);
          } catch (error) {
            result.failed.push({ id: noteId, error: error instanceof Error ? error.message : String(error) });
          }
        }
        if ((operation === 'clear' && (!receipt || cleared.size !== receipt.cleared.length)) ||
            restored.size !== (receipt?.restored?.length ?? 0))
          store.savePreference(receiptKey, { document, ids: receipt?.ids || [...requested], cleared: [...cleared], restored: [...restored] });
      });
      if (operation === 'undo-clear') result.restoredIds = restoredIds;
      result.annotations = store.annotations(id).filter(note => !note.taskId && scope.includes(note));
      return result;
    });
  }
  // What the last build reported, placed on its PDF, and the TeX log itself.
  app.get<{ Params: { id: string } }>('/api/projects/:id/manuscript/problems', project(), async request => manuscripts.problems(await requestedSession(request)));
  app.get<{ Params: { id: string } }>('/api/projects/:id/manuscript/log', project(), async (request, reply) => reply.type('text/plain; charset=utf-8').header('Cache-Control', 'no-store').send(manuscripts.log(await requestedSession(request))));
  app.post<{ Params: { id: string }; Body: { failureId?: unknown; agent?: unknown; model?: unknown } }>('/api/projects/:id/manuscript/repair', project(), request => {
    const paper = store.project(request.params.id), body = request.body;
    const selected = body?.agent;
    if (!isAgentId(selected)) throw new Error('Connect the selected agent before diagnosing compilation problems.');
    return manuscripts.repair(paper.id, paper.path, string(body.failureId, 'Compilation failure ID', 64), prompt => workspace.diagnoseLatexBuild(paper.path, prompt, {
      agent: selected, model: typeof body.model === 'string' ? body.model : undefined, projectId: paper.id,
    }));
  });
  // Exact word places for the PDF view's selection layer; immutable per build key.
  app.get<{ Params: { id: string }; Querystring: { key?: string; page?: string } }>('/api/projects/:id/manuscript/words', project(), async (request, reply) => {
    const project = store.project(request.params.id);
    const words = await manuscripts.words(project.id, String(request.query.key || ''), Number(request.query.page));
    return reply.header('Cache-Control', 'private, max-age=31536000, immutable').send(words);
  });
  const pdfName = (name: string, suffix = '') => (name.replace(/[^\w.-]+/g, '-').replace(/^-+|-+$/g, '') || 'manuscript') + suffix + '.pdf';
  app.get<{ Params: { id: string }; Querystring: { key?: string; download?: string } }>('/api/projects/:id/manuscript.pdf', project(), (request, reply) => {
    const project = store.project(request.params.id), key = String(request.query.key || ''), pdf = manuscripts.pdf(project.id, key);
    if (MARKDOWN_FILE.test(pdf)) throw Object.assign(new Error('This file is not a PDF.'), { statusCode: 404 });
    // A Fast Preview draft is for quick reading only: exporting it as the
    // paper's PDF is refused, so a draft is never mistaken for the final PDF.
    if (request.query.download === '1') manuscripts.assertFinalPdf(project.id, key, 'A Fast Preview draft cannot be exported as the final PDF');
    // Each key names one immutable build, so the viewer can cache and range-read it.
    return reply.type('application/pdf').header('Content-Disposition', `${request.query.download === '1' ? 'attachment' : 'inline'}; filename="${pdfName(project.name)}"`).header('Cache-Control', 'private, max-age=31536000, immutable').header('X-Preview-Quality', manuscripts.isDraftPreview(project.id, key) ? 'draft' : 'final').sendFile(path.basename(pdf), path.dirname(pdf), PDF_SEND_OPTIONS);
  });
  // A Markdown document's build is its source as built, which the page renders.
  app.get<{ Params: { id: string }; Querystring: { key?: string } }>('/api/projects/:id/manuscript/markdown', project(), async (request, reply) => {
    const built = manuscripts.pdf(request.params.id, String(request.query.key || ''));
    if (!MARKDOWN_FILE.test(built)) throw Object.assign(new Error('This manuscript compiles to a PDF.'), { statusCode: 404 });
    return reply.header('Cache-Control', 'private, max-age=31536000, immutable').send({ text: await fs.promises.readFile(built, 'utf8') });
  });
  // Live Typst preview from an unsaved editor buffer: compiles directly to PDF
  // bytes without writing to the repository or waiting for a full build + map.
  app.post<{ Params: { id: string }; Body: { file?: unknown; text?: unknown; document?: unknown } }>('/api/projects/:id/manuscript/typst-preview', { ...project(), bodyLimit: 8 * 1024 * 1024 }, async (request, reply) => {
    const paper = store.project(request.params.id), body = (request.body || {}) as { file?: unknown; text?: unknown; document?: unknown };
    const file = typeof body.file === 'string' ? body.file : '';
    const text = typeof body.text === 'string' ? body.text : null;
    if (!file || text === null) throw Object.assign(new Error('Missing file or text.'), { statusCode: 400 });
    const doc = (typeof body.document === 'string' && body.document.trim()) || await manuscripts.document(paper.id, paper.path);
    if (!doc || !/\.typ$/i.test(doc)) throw Object.assign(new Error('Live preview is available for Typst documents only.'), { statusCode: 400 });
    const abort = new AbortController();
    const onClose = () => { if (!reply.raw.writableEnded) abort.abort(); };
    reply.raw.on('close', onClose);
    try {
      const result = await compileTypstPreview({ projectId: paper.id, root: paper.path, document: doc, file, text, signal: abort.signal, taskCenter });
      reply.header('Cache-Control', 'no-store');
      if (result.ok) return reply.type('application/pdf').send(result.pdf);
      return reply.type('application/json').send(result);
    } finally {
      reply.raw.off('close', onClose);
    }
  });
  const sendDocumentAsset = async (projectId: string, rawPath: string, reply: any, requestedDoc?: string) => {
    const paper = store.project(projectId);
    const doc = requestedDoc?.trim() || await manuscripts.document(paper.id, paper.path);
    const asset = documentAssetPath(paper, doc, rawPath);
    if (!asset) throw Object.assign(new Error('Image not found.'), { statusCode: 404 });
    return reply
      .type(asset.mime)
      .header('X-Content-Type-Options', 'nosniff')
      .header('Content-Security-Policy', "default-src 'none'; sandbox")
      .header('Cross-Origin-Resource-Policy', 'same-origin')
      .header('Cache-Control', 'private, no-cache')
      .send(fs.createReadStream(asset.file));
  };
  // Local images beside a Markdown document (or inside the project document's folder).
  app.get<{ Params: { id: string }; Querystring: { path?: string; doc?: string } }>('/api/projects/:id/manuscript/asset', project(), (request, reply) =>
    sendDocumentAsset(request.params.id, String(request.query.path || ''), reply, typeof request.query.doc === 'string' ? request.query.doc : undefined));
  // The same build with standard PDF annotations for its current notes.
  app.get<{ Params: { id: string }; Querystring: { key?: string; includeResolved?: string } }>('/api/projects/:id/manuscript/annotated.pdf', project(), async (request, reply) => {
    const project = store.project(request.params.id), key = String(request.query.key || '');
    const includeResolved = request.query.includeResolved === '1';
    if (MARKDOWN_FILE.test(manuscripts.pdf(project.id, key))) throw Object.assign(new Error('This file is not a PDF.'), { statusCode: 404 });
    manuscripts.assertFinalPdf(project.id, key, 'A Fast Preview draft cannot be exported with notes');
    const notes = store.annotations(project.id).filter(note => !note.taskId && !isTaskReviewNote(note) && note.key === key && (includeResolved || !note.resolution))
      .map(note => ({
        id: note.id,
        page: note.page,
        rect: note.rect,
        rects: note.rects,
        comment: note.comment,
        group: note.group,
        kind: note.kind,
        stamp: note.stamp,
        review: Boolean(note.aiReview),
        author: note.author?.name,
        ...(note.kind === 'delete' ? { strike: true } : {}),
        ...(note.pdfImport?.replyTo ? { replyTo: note.pdfImport.replyTo } : {}),
      }));
    const pdf = await manuscripts.annotatedPdf(project.id, key, notes);
    return reply.type('application/pdf').header('Content-Disposition', `attachment; filename="${pdfName(project.name, '-annotated')}"`).header('Cache-Control', 'no-store').send(Buffer.from(pdf.buffer, pdf.byteOffset, pdf.byteLength));
  });
  // Import standard ISO 32000 PDF annotations from an external or round-tripped PDF.
  const MAX_IMPORT_PDF_BYTES = 50 * 1024 * 1024;
  const normalizeComment = (text: string) => text.replace(/\r\n?/g, '\n').trim();
  const sameRect = (a: [number, number, number, number], b: [number, number, number, number], tol = 0.005) =>
    Math.abs(a[0] - b[0]) <= tol && Math.abs(a[1] - b[1]) <= tol && Math.abs(a[2] - b[2]) <= tol && Math.abs(a[3] - b[3]) <= tol;
  const sameExternalFallback = (candidate: ExtractedAnnotation, existing: Annotation): boolean => {
    if (existing.pdfImport?.id || existing.pdfImport?.replyTo) return false;
    if (candidate.page !== existing.page) return false;
    if ((candidate.kind ?? '') !== (existing.kind ?? '')) return false;
    if ((candidate.group ?? '') !== (existing.group ?? '')) return false;
    if ((candidate.author?.trim() ?? '') !== (existing.author?.name?.trim() ?? '')) return false;
    if (Boolean(candidate.rects.length) !== Boolean(existing.rects?.length)) return false;
    if (existing.pdfImport?.subtype && existing.pdfImport.subtype !== candidate.subtype) return false;
    if (normalizeComment(candidate.comment) !== normalizeComment(existing.comment)) return false;
    if (candidate.kind === 'point') {
      const cxA = (candidate.rect[0] + candidate.rect[2]) / 2, cyA = (candidate.rect[1] + candidate.rect[3]) / 2;
      const cxB = (existing.rect[0] + existing.rect[2]) / 2, cyB = (existing.rect[1] + existing.rect[3]) / 2;
      return Math.abs(cxA - cxB) <= 0.015 && Math.abs(cyA - cyB) <= 0.015;
    }
    if (candidate.rects.length) {
      const existRects = existing.rects!;
      return candidate.rects.length === existRects.length && candidate.rects.every((rect, index) => sameRect(rect, existRects[index]));
    }
    return sameRect(candidate.rect, existing.rect);
  };
  const readBoundedStream = async (stream: NodeJS.ReadableStream, maxBytes: number): Promise<Buffer> => {
    const chunks: Buffer[] = [];
    let total = 0;
    let exceeded = false;
    for await (const chunk of stream) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.length;
      if (exceeded) continue;
      if (total > maxBytes) {
        exceeded = true;
        chunks.length = 0;
        continue;
      }
      chunks.push(buf);
    }
    if (exceeded) throw Object.assign(new Error('This PDF file is too large to import.'), { statusCode: 413 });
    return Buffer.concat(chunks, total);
  };
  app.register(async uploads => {
    await uploads.register(multipart, { limits: { fileSize: MAX_IMPORT_PDF_BYTES, files: 1, parts: 4, fields: 2 } });
    uploads.addContentTypeParser(['application/octet-stream', 'application/pdf'], (_request, payload, done) => done(null, payload));
    uploads.setErrorHandler((error, _request, reply) => {
      const err = error as Error & { code?: string; statusCode?: number; errorValues?: Record<string, string | number> };
      if (err.code === 'FST_ERR_CTP_BODY_TOO_LARGE' || err.code === 'FST_REQ_FILE_TOO_LARGE') {
        return reply.code(413).send({ error: 'This PDF file is too large to import.' });
      }
      return reply.code(err.statusCode || 400).send({ error: err.message, ...(err.errorValues && { errorValues: err.errorValues }) });
    });
    uploads.post<{ Params: { id: string }; Querystring: { key?: string } }>('/api/projects/:id/manuscript/annotations/import', project(), async (request): Promise<PdfAnnotationImportResult> => {
      const current = store.project(request.params.id);
      const queryKey = typeof request.query.key === 'string' && request.query.key.trim() ? request.query.key.trim() : '';
      if (queryKey) {
        if (MARKDOWN_FILE.test(manuscripts.pdf(current.id, queryKey))) throw Object.assign(new Error('This file is not a PDF.'), { statusCode: 400 });
        manuscripts.assertFinalPdf(current.id, queryKey, 'Notes cannot be imported onto a Fast Preview draft');
      }
      let fieldKey = '';
      let pdfBytes: Buffer | null = null;
      if (request.isMultipart()) {
        try {
          for await (const part of request.parts()) {
            if (part.type === 'field') {
              if (part.fieldname === 'key' && typeof part.value === 'string') fieldKey = part.value.trim();
              continue;
            }
            if (pdfBytes) {
              part.file.resume();
              continue;
            }
            const buf = await readBoundedStream(part.file, MAX_IMPORT_PDF_BYTES);
            if (part.file.truncated) throw Object.assign(new Error('This PDF file is too large to import.'), { statusCode: 413 });
            pdfBytes = buf;
          }
        } catch (error: any) {
          if (error?.statusCode) throw error;
          if (error?.code === 'FST_REQ_FILE_TOO_LARGE') throw Object.assign(new Error('This PDF file is too large to import.'), { statusCode: 413 });
          throw Object.assign(new Error('Upload a PDF file to import annotations.'), { statusCode: 400 });
        }
      } else if (request.body && typeof (request.body as NodeJS.ReadableStream).pipe === 'function') {
        pdfBytes = await readBoundedStream(request.body as NodeJS.ReadableStream, MAX_IMPORT_PDF_BYTES);
      } else {
        throw Object.assign(new Error('Upload a PDF file to import annotations.'), { statusCode: 400 });
      }
      const key = string(queryKey || fieldKey || manuscripts.currentKey(current.id) || '', 'Preview key', 64);
      manuscripts.assertFinalPdf(current.id, key, 'Notes cannot be imported onto a Fast Preview draft');
      const manuscriptPdf = manuscripts.pdf(current.id, key);
      if (MARKDOWN_FILE.test(manuscriptPdf)) throw Object.assign(new Error('This file is not a PDF.'), { statusCode: 400 });
      if (!pdfBytes || pdfBytes.length < 5 || pdfBytes.subarray(0, 5).toString('latin1') !== '%PDF-') {
        throw Object.assign(new Error('This file is not a PDF.'), { statusCode: 400 });
      }
      let extracted: ExtractedAnnotation[];
      try {
        extracted = await manuscripts.extractPdfAnnotations(pdfBytes);
      } catch {
        throw Object.assign(new Error('Could not read annotations from this PDF.'), { statusCode: 400 });
      }
      const pages = await manuscripts.pageCount(current.id, key);
      const sameKind = (a?: Annotation['kind'], b?: Annotation['kind']) => (a ?? '') === (b ?? '');
      const unnamedBucketKey = (
        page: number,
        kind: Annotation['kind'],
        group: Annotation['group'],
        author: string | undefined,
        hasRects: boolean,
        comment: string,
      ) => `${page}\0${kind ?? ''}\0${group ?? ''}\0${author?.trim() ?? ''}\0${hasRects ? 1 : 0}\0${normalizeComment(comment)}`;
      interface ActiveIndex {
        byId: Map<string, Annotation>;
        byImportId: Map<string, Annotation[]>;
        byReplyTo: Map<string, Annotation>;
        unnamedByKey: Map<string, Annotation[]>;
      }
      const addToIndex = (index: ActiveIndex, note: Annotation) => {
        index.byId.set(note.id, note);
        if (note.pdfImport?.replyTo) {
          if (note.kind !== 'delete') index.byReplyTo.set(note.pdfImport.replyTo, note);
          return;
        }
        if (note.pdfImport?.id) {
          const bucketKey = `${note.page}:${note.pdfImport.id}`;
          const list = index.byImportId.get(bucketKey);
          if (list) list.push(note);
          else index.byImportId.set(bucketKey, [note]);
          return;
        }
        const bucketKey = unnamedBucketKey(
          note.page,
          note.kind,
          note.group,
          note.author?.name,
          Boolean(note.rects?.length),
          note.comment,
        );
        const list = index.unnamedByKey.get(bucketKey);
        if (list) list.push(note);
        else index.unnamedByKey.set(bucketKey, [note]);
      };
      const buildIndex = (list: Annotation[]): ActiveIndex => {
        const index: ActiveIndex = {
          byId: new Map(),
          byImportId: new Map(),
          byReplyTo: new Map(),
          unnamedByKey: new Map(),
        };
        for (const note of list) addToIndex(index, note);
        return index;
      };
      const loadActiveIndex = () => buildIndex(
        store.annotations(current.id).filter(note => note.deletedAt === undefined && !note.taskId && !isTaskReviewNote(note) && note.key === key),
      );
      const updateIndexedNote = (index: ActiveIndex, saved: Annotation) => {
        const prev = index.byId.get(saved.id);
        index.byId.set(saved.id, saved);
        if (saved.pdfImport?.replyTo) {
          if (saved.kind !== 'delete') index.byReplyTo.set(saved.pdfImport.replyTo, saved);
          return;
        }
        if (saved.pdfImport?.id) {
          const list = index.byImportId.get(`${saved.page}:${saved.pdfImport.id}`);
          if (list) {
            const idx = list.findIndex(entry => entry.id === saved.id);
            if (idx >= 0) list[idx] = saved;
            else list.push(saved);
          } else {
            index.byImportId.set(`${saved.page}:${saved.pdfImport.id}`, [saved]);
          }
          return;
        }
        const bucketKey = unnamedBucketKey(
          saved.page,
          saved.kind,
          saved.group,
          saved.author?.name,
          Boolean(saved.rects?.length),
          saved.comment,
        );
        if (prev && !prev.pdfImport?.id && !prev.pdfImport?.replyTo) {
          const prevKey = unnamedBucketKey(
            prev.page,
            prev.kind,
            prev.group,
            prev.author?.name,
            Boolean(prev.rects?.length),
            prev.comment,
          );
          if (prevKey !== bucketKey) {
            const oldList = index.unnamedByKey.get(prevKey);
            if (oldList) {
              const oldIdx = oldList.findIndex(entry => entry.id === prev.id);
              if (oldIdx >= 0) oldList.splice(oldIdx, 1);
              if (!oldList.length) index.unnamedByKey.delete(prevKey);
            }
          }
        }
        const list = index.unnamedByKey.get(bucketKey);
        if (list) {
          const idx = list.findIndex(entry => entry.id === saved.id);
          if (idx >= 0) list[idx] = saved;
          else list.push(saved);
        } else {
          index.unnamedByKey.set(bucketKey, [saved]);
        }
      };
      const findIdentityMatch = (index: ActiveIndex, item: ExtractedAnnotation): Annotation | undefined => {
        if (item.sourceId) {
          // Match by exact Papilot note ID (including orphaned strikeout reply notes
          // exported as standalone highlights), while enforcing compatible kind.
          const direct = index.byId.get(item.sourceId);
          if (direct && sameKind(item.kind, direct.kind)) return direct;
          const foreign = index.byImportId.get(`${item.page}:papilot:${item.sourceId}`);
          return foreign?.find(existing => sameKind(item.kind, existing.kind));
        }
        if (item.externalId) {
          const list = index.byImportId.get(`${item.page}:${item.externalId}`);
          return list?.find(existing => !existing.pdfImport?.replyTo && sameKind(item.kind, existing.kind));
        }
        return undefined;
      };
      const findFallbackMatch = (index: ActiveIndex, item: ExtractedAnnotation): Annotation | undefined => {
        if (item.sourceId || item.externalId) return undefined;
        const bucketKey = unnamedBucketKey(
          item.page,
          item.kind,
          item.group,
          item.author,
          Boolean(item.rects.length),
          item.comment,
        );
        const candidates = index.unnamedByKey.get(bucketKey);
        return candidates?.find(existing => sameExternalFallback(item, existing));
      };
      const recheckEditable = (noteId: string): Annotation | null => {
        let live: Annotation;
        try { live = store.annotation(current.id, noteId); } catch { return null; }
        if (live.deletedAt !== undefined || live.taskId || isTaskReviewNote(live) || workspace.annotationSending(live.id, live) || live.key !== key) {
          return null;
        }
        return live;
      };
      const recordCreated = (note: Annotation) => {
        store.recordActivity({
          key: `note:${note.id}`,
          at: note.createdAt,
          kind: 'annotation_created',
          projectId: current.id,
          data: { source: 'author', ...(note.group ? { group: note.group } : {}), ...(note.kind ? { markKind: note.kind } : {}), projectName: current.name },
        });
      };

      const initialIndex = loadActiveIndex();
      let currentIndex: ActiveIndex = {
        byId: new Map(initialIndex.byId),
        byImportId: new Map([...initialIndex.byImportId].map(([k, v]) => [k, [...v]])),
        byReplyTo: new Map(initialIndex.byReplyTo),
        unnamedByKey: new Map([...initialIndex.unnamedByKey].map(([k, v]) => [k, [...v]])),
      };
      const document = manuscripts.documentOf(current.id, key);
      const imported: Annotation[] = [];
      const updated: Annotation[] = [];
      let skippedDuplicates = 0;
      let skippedOutOfRange = 0;
      let totalFound = 0;
      for (const item of extracted) {
        totalFound++;
        if (item.strikeoutReplies) totalFound++;
        if (item.page < 0 || item.page >= pages) {
          skippedOutOfRange++;
          if (item.strikeoutReplies) skippedOutOfRange++;
          continue;
        }
        const initialIdentity = findIdentityMatch(initialIndex, item);
        const initialFallback = initialIdentity ? undefined : findFallbackMatch(initialIndex, item);
        const initialMatch = initialIdentity ?? initialFallback;
        let parentNote: Annotation | null = null;
        let resolvedFromInitial = false;
        if (initialMatch) {
          // Single targeted live-state check: if a note matched at import start
          // (named or unnamed) was deleted or started sending concurrently while
          // locating an earlier item, never resurrect or recreate it.
          const live = recheckEditable(initialMatch.id);
          if (!live) {
            skippedDuplicates++;
            if (item.strikeoutReplies) skippedDuplicates++;
            continue;
          }
          if (initialIdentity) {
            resolvedFromInitial = true;
            parentNote = live;
            const nextComment = normalizeComment(item.comment);
            const prevComment = normalizeComment(live.comment);
            if (nextComment === prevComment || (!nextComment && live.kind !== 'delete' && Boolean(prevComment))) {
              skippedDuplicates++;
            } else {
              const saved = store.saveAnnotation(clearResolution({ ...live, comment: item.comment }));
              updateIndexedNote(currentIndex, saved);
              parentNote = saved;
              updated.push(saved);
            }
          } else if (sameExternalFallback(item, live)) {
            // Live note still matches all fallback attributes -> true duplicate.
            resolvedFromInitial = true;
            parentNote = live;
            skippedDuplicates++;
          }
        }
        if (!resolvedFromInitial) {
          const identityMatch = findIdentityMatch(currentIndex, item);
          const fallbackMatch = identityMatch ? undefined : findFallbackMatch(currentIndex, item);
          if (identityMatch) {
            const live = recheckEditable(identityMatch.id);
            if (!live) {
              skippedDuplicates++;
              if (item.strikeoutReplies) skippedDuplicates++;
              continue;
            }
            parentNote = live;
            const nextComment = normalizeComment(item.comment);
            const prevComment = normalizeComment(live.comment);
            if (nextComment === prevComment || (!nextComment && live.kind !== 'delete' && Boolean(prevComment))) {
              skippedDuplicates++;
            } else {
              const saved = store.saveAnnotation(clearResolution({ ...live, comment: item.comment }));
              updateIndexedNote(currentIndex, saved);
              parentNote = saved;
              updated.push(saved);
            }
          } else if (fallbackMatch) {
            const live = recheckEditable(fallbackMatch.id);
            if (!live) {
              skippedDuplicates++;
              if (item.strikeoutReplies) skippedDuplicates++;
              continue;
            }
            parentNote = live;
            skippedDuplicates++;
          } else {
            let quote = '';
            let source: Annotation['source'] = null;
            try {
              const located = await manuscripts.locate(current.id, key, item.page, item.rect, item.rects, '', undefined, { point: item.kind === 'point' });
              quote = located.quote || '';
              source = located.source ?? null;
            } catch {
              // Keep the imported annotation even if text/SyncTeX lookup fails on an edge-case page.
            }
            // Refresh live index after async locate() so concurrent creates/deletes are observed.
            currentIndex = loadActiveIndex();
            const lateIdentity = findIdentityMatch(currentIndex, item);
            const lateFallback = lateIdentity ? undefined : findFallbackMatch(currentIndex, item);
            if (lateIdentity) {
              const live = recheckEditable(lateIdentity.id);
              if (!live) {
                skippedDuplicates++;
                if (item.strikeoutReplies) skippedDuplicates++;
                continue;
              }
              parentNote = live;
              const nextComment = normalizeComment(item.comment);
              const prevComment = normalizeComment(live.comment);
              if (nextComment === prevComment || (!nextComment && live.kind !== 'delete' && Boolean(prevComment))) {
                skippedDuplicates++;
              } else {
                const saved = store.saveAnnotation({ ...live, comment: item.comment });
                updateIndexedNote(currentIndex, saved);
                parentNote = saved;
                updated.push(saved);
              }
            } else if (lateFallback) {
              const live = recheckEditable(lateFallback.id);
              if (!live) {
                skippedDuplicates++;
                if (item.strikeoutReplies) skippedDuplicates++;
                continue;
              }
              parentNote = live;
              skippedDuplicates++;
            } else {
              const pdfImportId = item.externalId || (item.sourceId ? `papilot:${item.sourceId}` : undefined);
              const note = store.saveAnnotation({
                id: randomUUID(),
                projectId: current.id,
                ...(document ? { document } : {}),
                key,
                page: item.page,
                rect: item.rect,
                ...(item.rects.length ? { rects: item.rects } : {}),
                ...(item.group ? { group: item.group } : {}),
                ...(item.kind ? { kind: item.kind } : {}),
                ...(item.stamp ? { stamp: item.stamp } : {}),
                ...(item.author ? { author: { id: 'pdf-import', name: item.author } } : {}),
                pdfImport: { ...(pdfImportId ? { id: pdfImportId } : {}), subtype: item.subtype },
                comment: item.comment,
                quote,
                source,
                createdAt: Date.now(),
              });
              recordCreated(note);
              addToIndex(currentIndex, note);
              parentNote = note;
              imported.push(note);
            }
          }
        }

        // Handle any /IRT discussion replies attached to a /StrikeOut as a separate
        // non-delete comment note linked structurally via `pdfImport.replyTo`.
        if (item.strikeoutReplies && parentNote) {
          const replyText = item.strikeoutReplies;
          const initialReply = initialIndex.byReplyTo.get(parentNote.id);
          const existingReply = initialReply ?? currentIndex.byReplyTo.get(parentNote.id);
          if (existingReply) {
            const liveReply = recheckEditable(existingReply.id);
            if (!liveReply) {
              skippedDuplicates++;
            } else if (normalizeComment(replyText) === normalizeComment(liveReply.comment)) {
              skippedDuplicates++;
            } else {
              const savedReply = store.saveAnnotation({ ...liveReply, comment: replyText });
              updateIndexedNote(currentIndex, savedReply);
              updated.push(savedReply);
            }
          } else {
            const replyNote = store.saveAnnotation({
              id: randomUUID(),
              projectId: current.id,
              ...(document ? { document } : {}),
              key,
              page: item.page,
              rect: item.rect,
              ...(item.rects.length ? { rects: item.rects } : {}),
              ...(item.group ? { group: item.group } : {}),
              pdfImport: { subtype: 'StrikeOutReply', replyTo: parentNote.id },
              comment: replyText,
              quote: parentNote.quote,
              source: parentNote.source,
              createdAt: Date.now(),
            });
            recordCreated(replyNote);
            addToIndex(currentIndex, replyNote);
            imported.push(replyNote);
          }
        }
      }
      return { imported, updated, skippedDuplicates, skippedOutOfRange, totalFound };
    });
  });
  app.post<{ Params: { id: string } }>('/api/requests/:id', { config: { resource: { request: 'id' } } }, request => { workspace.answer(request.params.id, request.body as any); return { ok: true }; });

  // The review viewer also shows a paper's uncommitted changes against its
  // last commit. Papilot answers those routes itself, ahead of the engine's
  // below, and the viewer posts with Papilot's token. Staging writes the
  // index; reverting writes files, so it waits for review actions and commits.
  const changesAccess = { config: { resource: { project: 'projectId' }, csrf: false as const } };
  const changesToken = (request: { headers: Record<string, unknown> }) => {
    if (!equals(String(request.headers['x-review-token'] || ''), options.csrf)) throw Object.assign(new Error('This page has expired. Refresh it and try again.'), { statusCode: 403 });
  };
  async function requestedChanges(request: { params: { projectId: string }; query: unknown }) {
    const document = await requestedDocument({ params: { id: request.params.projectId }, query: request.query });
    return document === undefined ? changes : changes.forDocument(request.params.projectId, document);
  }
  app.get<{ Params: { projectId: string }; Querystring: { round?: string } }>('/review/:projectId/api/changes/state', changesAccess, async request => {
    const project = store.project(request.params.projectId), round = Number(request.query.round);
    return (await requestedChanges(request)).state(project.id, project.path, options.csrf, Number.isSafeInteger(round) && round > 0 ? round : undefined);
  });
  app.get<{ Params: { projectId: string; number: string } }>('/review/:projectId/api/changes/rounds/:number', changesAccess, async request => (await requestedChanges(request)).detail(store.project(request.params.projectId).id, Number(request.params.number)));
  app.get<{ Params: { projectId: string; number: string; unit: string } }>('/review/:projectId/api/changes/rounds/:number/effects/:unit', changesAccess, async request =>
    (await requestedChanges(request)).effects(store.project(request.params.projectId).id, Number(request.params.number), request.params.unit));
  app.get<{ Params: { projectId: string; number: string }; Querystring: { check?: string; retry?: string } }>('/review/:projectId/api/changes/rounds/:number/references', changesAccess, async request => {
    const project = store.project(request.params.projectId);
    return (await requestedChanges(request)).references(project.id, project.path, Number(request.params.number), request.query.check === '1', request.query.retry === '1');
  });
  app.post<{ Params: { projectId: string; number: string } }>('/review/:projectId/api/changes/rounds/:number/references/confirm', changesAccess, async request => {
    changesToken(request);
    const project = store.project(request.params.projectId), b = request.body as any;
    if (typeof b?.id !== 'string' || typeof b?.confirmed !== 'boolean') throw new Error('Choose an entry to confirm.');
    return (await requestedChanges(request)).confirmReference(project.id, project.path, Number(request.params.number), b.id, b.confirmed);
  });
  app.get<{ Params: { projectId: string; number: string } }>('/review/:projectId/changes/pdf/:number', changesAccess, async (request, reply) => {
    const pdf = (await requestedChanges(request)).pdf(store.project(request.params.projectId).id, Number(request.params.number));
    return reply.type('application/pdf').sendFile(path.basename(pdf), path.dirname(pdf), PDF_SEND_OPTIONS);
  });
  app.get<{ Params: { projectId: string; number: string; file: string } }>('/review/:projectId/changes/files/:number/:file', changesAccess, async (request, reply) => {
    const file = (await requestedChanges(request)).file(store.project(request.params.projectId).id, Number(request.params.number), request.params.file);
    return reply.header('Cache-Control', 'private, max-age=31536000, immutable').type(file.endsWith('.svg') ? 'image/svg+xml' : 'image/png').send(fs.createReadStream(file));
  });
  // Local images referenced inside Markdown diffs in the review viewer.
  app.get<{ Params: { projectId: string }; Querystring: { path?: string; doc?: string } }>('/review/:projectId/manuscript/asset', changesAccess, (request, reply) =>
    sendDocumentAsset(request.params.projectId, String(request.query.path || ''), reply, typeof request.query.doc === 'string' ? request.query.doc : undefined));
  app.post<{ Params: { projectId: string } }>('/review/:projectId/api/changes/decide', changesAccess, async request => {
    changesToken(request);
    const project = store.project(request.params.projectId), b = request.body as any, action = CHANGE_ACTIONS[String(b?.action)];
    if (!action) throw new Error('Choose stage, unstage or revert.');
    const ids = Array.isArray(b.changes) ? b.changes.filter((id: unknown): id is string => typeof id === 'string') : [];
    const round = Number(b.round);
    return decideProjectChanges(project, await requestedChanges(request), action, round, ids);
  });
  app.post<{ Params: { projectId: string } }>('/review/:projectId/api/changes/undo', changesAccess, async request => {
    changesToken(request);
    const project = store.project(request.params.projectId), id = string((request.body as any)?.id, 'Revert ID', 80);
    return undoProjectChanges(project, await requestedChanges(request), id, false);
  });

  // The complete PDF of a round's new version, for the review's full paper.
  // A round may compile only the changed chapters; this compiles them all once.
  // While it compiles, `passes` names each earlier version that `?pass=`
  // serves: the chapters the round compiled, then each TeX pass of the whole.
  // `?version=before` is the round's old version, whole, for the side-by-side comparison.
  app.get<{ Params: { projectId: string; name: string; round: string }; Querystring: { pass?: string; build?: string; version?: string } }>('/review/:projectId/pdf/:name/:round', { config: { resource: { project: 'projectId' } } }, async (request, reply) => {
    const project = store.project(request.params.projectId), name = request.params.name, round = Number(request.params.round);
    const pass = request.query.pass === undefined ? null : Number(request.query.pass), before = request.query.version === 'before';
    if (!/^[a-z0-9-]+$/.test(name) || !Number.isSafeInteger(round) || round < 1 || (pass !== null && (!Number.isSafeInteger(pass) || pass < 1 || request.query.build !== undefined))
      || (request.query.version !== undefined && (!before || pass !== null || request.query.build !== undefined))) return reply.code(404).send({ error: 'Review resource not found.' });
    const pdf = before ? await fullPaperPdf(connectReview, project.path, name, round, 'before')
      : request.query.build !== undefined ? await paperBuildPdf(connectReview, project.path, name, round, request.query.build)
      : pass === null ? await fullPaperPdf(connectReview, project.path, name, round, 'after') : await paperPassPdf(connectReview, project.path, name, round, pass);
    return reply.type('application/pdf').sendFile(path.basename(pdf), path.dirname(pdf), PDF_SEND_OPTIONS);
  });
  app.get<{ Params: { projectId: string; name: string; round: string; page: string }; Querystring: { pass?: string; build?: string; version?: string } }>('/review/:projectId/pdf/:name/:round/page/:page', { config: { resource: { project: 'projectId' } } }, async (request, reply) => {
    const project = store.project(request.params.projectId), name = request.params.name, round = Number(request.params.round);
    const pageMatch = /^(\d+)\.svg$/.exec(request.params.page);
    const page = pageMatch ? Number(pageMatch[1]) : -1;
    const pass = request.query.pass === undefined ? null : Number(request.query.pass), before = request.query.version === 'before';
    if (!/^[a-z0-9-]+$/.test(name) || !Number.isSafeInteger(round) || round < 1 || !Number.isSafeInteger(page) || page < 0
      || (pass !== null && (!Number.isSafeInteger(pass) || pass < 1 || request.query.build !== undefined))
      || (request.query.version !== undefined && (!before || pass !== null || request.query.build !== undefined))) return reply.code(404).send({ error: 'Review resource not found.' });
    const pdf = before ? await fullPaperPdf(connectReview, project.path, name, round, 'before')
      : request.query.build !== undefined ? await paperBuildPdf(connectReview, project.path, name, round, request.query.build)
      : pass === null ? await fullPaperPdf(connectReview, project.path, name, round, 'after') : await paperPassPdf(connectReview, project.path, name, round, pass);
    const svg = await manuscripts.pageSvg(pdf, page);
    if (!svg) return reply.code(404).send({ error: 'Review resource not found.' });
    reply.header('X-Content-Type-Options', 'nosniff').header('Content-Security-Policy', "default-src 'none'; img-src data:; style-src 'unsafe-inline'; sandbox");
    if (request.query.build === undefined && pass === null) {
      const stat = await fs.promises.stat(pdf).catch(() => null);
      if (stat) {
        const etag = `"${stat.size.toString(16)}-${Math.trunc(stat.mtimeMs).toString(16)}-${page}"`;
        reply.header('ETag', etag).header('Cache-Control', 'private, no-cache');
        const inm = request.headers['if-none-match'];
        if (typeof inm === 'string' && inm.split(',').some(tag => { const clean = tag.trim().replace(/^W\//i, ''); return clean === '*' || clean === etag; })) return reply.code(304).send();
      } else reply.header('Cache-Control', 'no-store');
    } else reply.header('Cache-Control', request.query.build !== undefined ? 'private, max-age=31536000, immutable' : 'no-store');
    return reply.type('image/svg+xml; charset=utf-8').send(svg);
  });
  app.get<{ Params: { projectId: string; name: string; round: string }; Querystring: { after?: string } }>('/review/:projectId/pdf/:name/:round/passes', { config: { resource: { project: 'projectId' } } }, async (request, reply) => {
    const project = store.project(request.params.projectId), name = request.params.name, round = Number(request.params.round), after = Number(request.query.after ?? 0);
    if (!/^[a-z0-9-]+$/.test(name) || !Number.isSafeInteger(round) || round < 1 || !Number.isSafeInteger(after) || after < 0) return reply.code(404).send({ error: 'Review resource not found.' });
    return nextPaperPass(connectReview, project.path, name, round, after);
  });
  app.route<{ Params: { projectId: string; '*': string } }>({
    // The review page posts with the review engine's token rather than Papilot's.
    method: ['GET', 'POST'], url: '/review/:projectId/*', config: { resource: { project: 'projectId' }, csrf: false }, handler: async (request, reply) => {
      const project = store.project(request.params.projectId);
      const route = '/' + request.params['*'];
      if (route.includes('..') || !allowedReviewRoute(route, request.method)) return reply.code(404).send({ error: 'Review resource not found.' });
      // Reserve the navigation's speculation generation before awaiting upstream
      // so a slower earlier round response cannot cancel a newer round's build
      // of the same task.
      const roundRoute = request.method === 'GET' ? /^\/api\/tasks\/([a-z0-9-]+)\/rounds\/(\d+)$/.exec(route) : null;
      const roundGenerations = roundRoute ? reserveRoundSpeculation(project.path, ['before'], app, roundRoute[1]) : undefined;
      let navSpeculation: Promise<unknown> | undefined;
      try {
        const client = await connectReview(project.path);
      if (request.method === 'POST') {
        if (!equals(String(request.headers['x-review-token'] || ''), client.token)) return reply.code(403).send({ error: 'This review page has expired. Refresh it and try again.' });
      }
      const reviewTask = request.method === 'POST' ? store.tasks().find(t => t.projectId === project.id && t.name === route.split('/')[3]) : undefined;
      const writesFiles = /\/source$/.test(route) || route.endsWith('/undo') || (route.endsWith('/decide') && (request.body as any)?.action !== 'comment');
      // A comparison the page asks for reads the review and changes nothing,
      // and it can take as long as a build: it is neither a review action nor
      // the task's error.
      const comparison = /\/(?:rounds\/\d+\/mixed|source\/options\/preview)$/.test(route);
      if (request.method === 'POST' && writesFiles) string((request.body as any)?.id, 'Review action ID', 80);
      // The next poll waits for the summary a write is still reading.
      if (request.method === 'GET' && /^\/api\/tasks\/[a-z0-9-]+\/state$/.test(route)) {
        const task = store.tasks().find(t => t.projectId === project.id && t.name === route.split('/')[3]);
        if (task) await settled(workspace, task.id);
      }
      // Accepting leaves the task's worktree alone, and so does undoing an
      // accept or a comment: these go ahead while the agent edits it. Undoing
      // an accept of an earlier round publishes a round of the worktree, so
      // it waits like rejecting.
      // A reject waits for the turn to end in the engine, and so does
      // undoing one still waiting. Accepting a note option writes its
      // wording into the worktree, and so does undoing it: both wait.
      const besideAgent = Boolean(reviewTask?.deferred && AGENT_TURN.includes(reviewTask.status)) && (route.endsWith('/decide')
        ? ['accept', 'reject'].includes((request.body as any)?.action) && !(request.body as any)?.edits
        : route.endsWith('/undo') && await client.get<{ undo?: { id: string; kind: string; republish?: boolean; queued?: boolean; worktree?: boolean } | null }>(`${taskRoute(reviewTask!.name)}/state`)
          .then(state => state.undo?.id === (request.body as any)?.id && (state.undo?.kind !== 'reject' || Boolean(state.undo?.queued)) && !state.undo?.republish && !state.undo?.worktree, () => false));
      if (besideAgent && route.endsWith('/decide') && (request.body as any)?.action === 'reject') (request.body as any).queue = true;
      const input = request.body as { noteKey?: string; action?: string; changes?: string[]; round?: number } | undefined;
      const returns = new Map<string, { key: string; copy: Annotation }>();
      if (reviewTask && route.endsWith('/decide') && input?.action === 'reject') {
        const items = store.items(reviewTask.id);
        if (input.noteKey || items.some(item => item.meta?.notes?.some(note => note.id && !note.anchor?.round))) {
          const notes = await taskNoteResults(reviewTask, items, store.runs().filter(run => run.taskId === reviewTask.id), client);
          if (!Number.isSafeInteger(input.round) || !Array.isArray(input.changes)) throw new Error('The review changed. Reload the options.');
          const linked = await notesForRejection(reviewTask, client, notes, input.round!, input.changes, input.noteKey);
          for (const note of linked) {
            if (!note.note.id || note.note.anchor?.round || returns.has(note.note.id)) continue;
            const copy = returnCopy(reviewTask, note.note.id, { id: String((request.body as any).id), key: note.key });
            if (copy) returns.set(note.note.id, { key: note.key, copy });
          }
        }
      }
      let settles: string | undefined;
      const forward = async () => {
        const search = new URL(request.url, 'http://localhost').search;
        const response = await fetch(client.url + route + search, {
          method: request.method, headers: { 'Content-Type': 'application/json', 'X-Review-Token': client.token },
          ...(request.method === 'POST' ? { body: JSON.stringify(request.body) } : {}),
          signal: AbortSignal.timeout(120000), redirect: 'error',
        });
        reply.code(response.status);
        const type = response.headers.get('content-type') || 'application/octet-stream';
        const prefix = `/review/${project.id}`;
        if (type.includes('application/json')) {
          const value = await response.json();
          if (reviewTask && writesFiles && !confirmedReviewResponse(response.status, value, reviewTask.name)) throw new Error('The review engine could not confirm this action. Select Check status before continuing.');
          if (!response.ok && request.method === 'POST' && !comparison && (value as any).error) {
            const task = store.tasks().find(t => t.projectId === project.id && t.name === route.split('/')[3]);
            if (task) store.updateTask(task.id, { error: 'Review action failed: ' + (value as any).error });
          }
          // Saying what the page shows changes nothing about the task.
          if (response.ok && request.method === 'POST' && !comparison && !route.endsWith('/references/confirm') && !route.endsWith('/look')) {
            const task = store.tasks().find(t => t.projectId === project.id && t.name === route.split('/')[3]);
            if (task) {
              store.updateTask(task.id, { error: null });
              settles = task.id;
            }
          }
          // A round's new version as one complete PDF, which Papilot compiles,
          // lets the review show the changes in the whole paper.
          if (roundRoute && response.ok) rememberRoundInfo(project.path, roundRoute[1], Number(roundRoute[2]), value, app, roundGenerations);
          if (roundRoute && response.ok && !(value as { rendering?: string }).rendering && !(value as { sourceOnly?: boolean }).sourceOnly && !(value as { markdown?: unknown }).markdown) {
            Object.assign(value as object, {
              pdf: `${prefix}/pdf/${roundRoute[1]}/${roundRoute[2]}`,
              pdfBefore: `${prefix}/pdf/${roundRoute[1]}/${roundRoute[2]}?version=before`,
              pdfSvg: `${prefix}/pdf/${roundRoute[1]}/${roundRoute[2]}/page/{page}.svg`,
              pdfBeforeSvg: `${prefix}/pdf/${roundRoute[1]}/${roundRoute[2]}/page/{page}.svg?version=before`,
              passes: `${prefix}/pdf/${roundRoute[1]}/${roundRoute[2]}/passes`,
            });
            // Pre-compile the round's old version at navigation priority so
            // switching to side-by-side jumps ahead of background builds.
            navSpeculation = speculateRoundPapers(project.path, value, ['before'], app, roundGenerations, { task: roundRoute[1], priority: 'navigation' });
          }
          return rewriteReviewJson(value, prefix);
        }
        if (reviewTask && writesFiles) throw new Error('The review engine returned an unexpected response. Select Check status before continuing.');
        reply.type(type);
        if (type.includes('text/html')) return rewriteReviewHtml(await response.text(), prefix);
        const cache = response.headers.get('cache-control'); if (cache && route.startsWith('/files/')) reply.header('Cache-Control', cache);
        if (route.startsWith('/assets/')) reply.header('Cache-Control', 'private, max-age=31536000, immutable');
        return Buffer.from(await response.arrayBuffer());
      };
      if (request.method === 'POST' && !reviewTask) throw new Error('This review task does not belong to this workspace.');
      const readReturns = [...returns.values()].map(({ key, copy }) => ({ key, read: observeReturn(copy) }));
      const readUndo = reviewTask && route.endsWith('/undo') ? observeReturnUndo(reviewTask, String((request.body as any).id)) : undefined;
      let result: unknown;
      try { result = await (reviewTask && !comparison ? workspace.reviewWrite(reviewTask.id, writesFiles, forward, writesFiles ? { route, body: request.body as Record<string, unknown>, ...(returns.size ? { returnNotes: [...returns.values()].map(entry => entry.copy) } : {}) } : undefined, besideAgent) : forward()); }
      finally { if (settles) settle(workspace, settles); }
      if ((readUndo || readReturns.length) && confirmedReviewResponse(200, result, reviewTask!.name)) {
        const noteReturns = readUndo?.() ?? readReturns.map(({ key, read }) => ({ key, ...read() }));
        if (noteReturns.length) Object.assign(result as object, { noteReturns, ...(input?.noteKey ? { noteReturn: noteReturns[0] } : {}) });
      }
      if (reviewTask && route.endsWith('/decide') && input?.action === 'comment' && confirmedReviewResponse(200, result, reviewTask.name)) {
        const actionId = (request.body as any)?.id || (result as any)?.undo?.id || randomUUID();
        const count = Array.isArray(input.changes) ? Math.max(1, input.changes.length) : 1;
        store.recordActivity({
          key: `decision:${reviewTask.id}:${String(actionId)}`,
          at: Date.now(),
          kind: 'review_decision',
          projectId: project.id,
          taskId: reviewTask.id,
          agent: reviewTask.agent || 'codex',
          model: reviewTask.model,
          data: { action: 'comment', count, source: 'task', projectName: project.name },
        });
      }
        return annotateReviewState(result, store.tasks().filter(task => task.projectId === project.id));
      } finally {
        if (roundRoute && roundGenerations) {
          releaseRoundSpeculation(project.path, roundGenerations, app, roundRoute[1]);
          const wake = () => {
            if (!appClosed && warmProjects.has(project.id)) {
              warmAgain = true;
              void drainWarmup();
            }
          };
          if (navSpeculation) void navSpeculation.finally(wake);
          else wake();
        }
      }
    },
  });

  if (options.dist) await registerFrontend(app, options.dist);
  else {
    await app.register(staticFiles, { root: DATA, serve: false });
    app.get('/', (_request, reply) => reply.type('text/plain').send('Papilot: run npm run build, then restart the server.'));
  }
  return app;
}
