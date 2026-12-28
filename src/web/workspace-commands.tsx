import { useMemo, useRef } from 'react';
import { isAgentId, type AgentId, type Project, type Skill, type Task } from '../shared.ts';
import type { CustomTheme } from '../theme-import.ts';
import {
  PRESETS,
  PRESET_IDS,
  activePresetForMode,
  type Appearance,
  type ColorMode,
  type PresetId,
} from './appearance.ts';
import { agentLabel } from './agent-choice.ts';
import { isApplePlatform, pickerToggleShortcutLabel } from './agent-providers.ts';
import { BrandIcon } from './brand-icon.tsx';
import type {
  CommandPaletteActionItem,
  CommandPaletteEntry,
  CommandPaletteGroup,
  CommandPaletteSubmenuItem,
} from './command-palette-search.ts';
import { Icon } from './icons.tsx';
import { t, tn, useLanguage } from './i18n.ts';
import type { SettingsInitialPage } from './settings.tsx';
import { skillName } from './skills.tsx';
import type { Theme } from './theme.tsx';
import { FlatThemeSwatch } from './theme-dialogs.tsx';

const RECENT_TASK_LIMIT = 10;

export interface WorkspaceCommandsInput {
  readonly project: Project | undefined;
  readonly projects: readonly Project[];
  readonly singlePaper: boolean;
  readonly singleAgent: boolean;
  readonly tasks: readonly Task[];
  readonly pinnedTaskIds: readonly string[];
  readonly activeTask: Task | undefined;
  readonly activeTaskRunning: boolean;
  readonly activeTaskHasSource: boolean;
  readonly canRegenerateComparison: boolean;
  readonly page: 'manuscript' | 'library' | 'git' | 'task-center';
  readonly manuscriptOpen: boolean;
  readonly isMarkdownDoc: boolean;
  readonly isPlayground: boolean;
  readonly hosted: boolean;
  readonly showConnectSettings: boolean;
  readonly showStatisticsSettings: boolean;
  readonly showExperimentsSettings: boolean;
  readonly online: boolean;
  readonly gitAvailable: boolean;
  readonly gitChangedCount: number;
  readonly libraryProblemCount: number;
  readonly buildProblemCount: number;
  readonly noteCount: number;
  readonly hasPdfNotes: boolean;
  readonly canSyncOverleaf: boolean;
  readonly overleafLinked: boolean;
  readonly pdfKey: string | undefined;
  readonly skills: readonly Skill[];
  readonly sidebarVisible: boolean;
  readonly panelsShown: boolean;
  readonly panelsHidden: boolean;
  readonly mobile: boolean;
  readonly theme: Theme;
  readonly resolvedTheme: ColorMode;
  readonly appearance: Appearance;
  readonly customThemes: readonly CustomTheme[];
  readonly shortPath: (path: string) => string;
  readonly formatAgo: (timestamp: number) => string;
  readonly onNewTask: () => void;
  readonly onSelectSkill: (skill: Skill) => void;
  readonly onSwitchWorkspace: (taskId: string, openReview?: boolean, allowArchived?: boolean) => void;
  readonly onOpenSource: () => void;
  readonly onCompileManuscript: () => void;
  readonly onShowBuildProblems: () => void;
  readonly onOpenMyNotes: () => void;
  readonly onCheckCitations: () => void;
  readonly onRegenerateReview: () => void;
  readonly onOpenLibrary: () => void;
  readonly onOpenGit: () => void;
  readonly onOpenOverleaf: () => void;
  readonly onOpenPdfTab: () => void;
  readonly onExportPdf: (withNotes: boolean) => void;
  readonly onImportPdfNotes: () => void;
  readonly onPrintDocument: () => void;
  readonly onOpenModelPicker: (command?: 'toggle' | 'permissions') => void;
  readonly onShowTaskChat: () => void;
  readonly onShowTaskReview: () => void;
  readonly onTogglePinTask: (task: Task) => void;
  readonly onRenameTask: (task: Task) => void;
  readonly onToggleArchiveTask: (task: Task) => void;
  readonly onDeleteTask: (task: Task) => void;
  readonly onPauseTask: (task: Task) => void;
  readonly onSelectProject: (projectId: string) => void;
  readonly onCreateDocument: () => void;
  readonly onBrowseTemplates: () => void;
  readonly onImportDocument: () => void;
  readonly onToggleSidebar: () => void;
  readonly onTogglePanels: () => void;
  readonly onResetPanels: () => void;
  readonly onSetTheme: (theme: Theme) => void;
  readonly onSetAppearance: (appearance: Appearance) => void;
  readonly onOpenSettings: (page?: SettingsInitialPage) => void;
  readonly onOpenSetupGuide?: () => void;
}

function presetLabel(id: PresetId): string {
  if (id === 'papilot') return 'Papilot';
  if (id === 'paper') return t('Paper');
  if (id === 'slate') return t('Slate');
  return id.charAt(0).toUpperCase() + id.slice(1);
}

function permissionsShortcutLabel(): string {
  return isApplePlatform() ? '⌘⇧A' : 'Ctrl+Shift+A';
}

function taskIcon(task: Task) {
  const brand: AgentId | null =
    task.agent && isAgentId(task.agent) ? task.agent : task.mode === 'citations' ? null : 'codex';
  return brand ? <BrandIcon name={brand} size={16} /> : <Icon name="chat" size={16} />;
}

export function useWorkspaceCommands(input: WorkspaceCommandsInput): {
  rootGroups: CommandPaletteGroup[];
  searchOnlyGroups: CommandPaletteGroup[];
} {
  const { language: uiLanguage } = useLanguage();
  // Always invoke the freshest callbacks without forcing full command list rebuilds or risking stale closures.
  const latestRef = useRef(input);
  latestRef.current = input;

  return useMemo(() => {
    const {
      project,
      projects,
      singlePaper,
      singleAgent,
      tasks,
      pinnedTaskIds,
      activeTask,
      activeTaskRunning,
      activeTaskHasSource,
      canRegenerateComparison,
      page,
      manuscriptOpen,
      isMarkdownDoc,
      isPlayground,
      hosted,
      showConnectSettings,
      showStatisticsSettings,
      showExperimentsSettings,
      online,
      gitAvailable,
      gitChangedCount,
      libraryProblemCount,
      buildProblemCount,
      noteCount,
      hasPdfNotes,
      canSyncOverleaf,
      overleafLinked,
      pdfKey,
      skills,
      sidebarVisible,
      panelsShown,
      panelsHidden,
      mobile,
      theme,
      resolvedTheme,
      appearance,
      customThemes,
      shortPath,
      formatAgo,
    } = input;

    const pinOrder = new Map(pinnedTaskIds.map((id, index) => [id, index]));
    const activeTaskPinned = Boolean(activeTask && pinOrder.has(activeTask.id));
    const actions: CommandPaletteEntry[] = [];

    // 1. Highest-frequency daily academic writing & review loop
    if (project) {
      actions.push({
        kind: 'action',
        value: 'action:new-task',
        title: t('New task'),
        searchTerms: ['new task', 'compose', 'prompt', 'ask agent', 'edit', t('New task')],
        icon: <Icon name="compose" size={16} />,
        run: () => latestRef.current.onNewTask(),
      });

      // Context-aware #2: Current task controls when reviewing a task
      if (activeTask && activeTask.status !== 'deleting') {
        const isCitationsTask = activeTask.mode === 'citations';
        const taskActions: CommandPaletteActionItem[] = [];

        if (!isCitationsTask) {
          taskActions.push(
            {
              kind: 'action',
              value: 'task-action:chat',
              title: t('Open task chat'),
              searchTerms: ['chat', 'conversation', 'messages', 'task', t('Open task chat')],
              icon: <Icon name="chat" size={16} />,
              run: () => latestRef.current.onShowTaskChat(),
            },
            {
              kind: 'action',
              value: 'task-action:review',
              title: t('Open task review'),
              searchTerms: ['review', 'diff', 'changes', 'comparison', t('Open task review')],
              icon: <Icon name="diff" size={16} />,
              run: () => latestRef.current.onShowTaskReview(),
            },
          );
        }

        if (canRegenerateComparison) {
          taskActions.push({
            kind: 'action',
            value: 'task-action:regenerate-review',
            title: t('Regenerate PDF comparison'),
            searchTerms: ['regenerate', 'rebuild', 'comparison', 'review', 'pdf', t('Regenerate PDF comparison')],
            icon: <Icon name="refresh" size={16} />,
            run: () => latestRef.current.onRegenerateReview(),
          });
        }

        if (activeTaskRunning && online) {
          taskActions.push({
            kind: 'action',
            value: 'task-action:pause',
            title: t('Pause task'),
            searchTerms: ['pause', 'stop', 'interrupt', 'cancel', t('Pause task')],
            icon: <Icon name="pause" size={16} />,
            run: () => latestRef.current.onPauseTask(activeTask),
          });
        }

        if (!isPlayground && !activeTask.archivedAt && online) {
          taskActions.push({
            kind: 'action',
            value: 'task-action:pin',
            title: activeTaskPinned ? t('Unpin task') : t('Pin task'),
            searchTerms: ['pin', 'unpin', 'favorite', 'task', t('Pin task'), t('Unpin task')],
            icon: <Icon name={activeTaskPinned ? 'unpin' : 'pin'} size={16} />,
            run: () => latestRef.current.onTogglePinTask(activeTask),
          });
        }

        taskActions.push({
          kind: 'action',
          value: 'task-action:rename',
          title: t('Rename task'),
          searchTerms: ['rename', 'title', 'task', t('Rename task')],
          icon: <Icon name="pencil" size={16} />,
          run: () => latestRef.current.onRenameTask(activeTask),
        });

        if (online) {
          taskActions.push(
            {
              kind: 'action',
              value: 'task-action:archive',
              title: activeTask.archivedAt ? t('Restore task') : t('Archive task'),
              searchTerms: ['archive', 'restore', 'task', t('Archive task'), t('Restore task')],
              icon: <Icon name={activeTask.archivedAt ? 'restore' : 'archive'} size={16} />,
              run: () => latestRef.current.onToggleArchiveTask(activeTask),
            },
            {
              kind: 'action',
              value: 'task-action:delete',
              title: t('Delete task…'),
              searchTerms: ['delete', 'remove', 'trash', 'task', t('Delete task…')],
              icon: <Icon name="trash" size={16} />,
              run: () => latestRef.current.onDeleteTask(activeTask),
            },
          );
        }

        actions.push({
          kind: 'submenu',
          value: 'action:current-task',
          title: t('Current task'),
          description: activeTask.title,
          placeholder: t('Search task actions…'),
          searchTerms: ['task', 'chat', 'review', 'pin', 'rename', 'archive', 'delete', 'pause', t('Current task')],
          icon: taskIcon(activeTask),
          groups: [{ value: 'current-task-actions', label: activeTask.title, items: taskActions }],
        });
      }

      if (!manuscriptOpen) {
        actions.push({
          kind: 'action',
          value: 'action:manuscript',
          title: t('Open Manuscript'),
          searchTerms: ['manuscript', 'pdf', 'paper', 'document', t('Manuscript'), t('Open Manuscript')],
          icon: <Icon name={project.origin ? 'paper' : 'pdf'} size={16} />,
          run: () => latestRef.current.onSwitchWorkspace(''),
        });
      }

      if (!isMarkdownDoc && buildProblemCount > 0) {
        actions.push({
          kind: 'action',
          value: 'action:build-problems',
          title: t('Show build problems'),
          searchTerms: ['problems', 'errors', 'warnings', 'latex', 'typst', 'log', 'build', t('Show build problems')],
          icon: <Icon name="alert" size={16} />,
          titleTrailingContent: <span className="command-palette-badge">{buildProblemCount}</span>,
          run: () => latestRef.current.onShowBuildProblems(),
        });
      }

      if (!isMarkdownDoc) {
        actions.push({
          kind: 'action',
          value: 'action:compile',
          title: t('Recompile PDF'),
          searchTerms: ['compile', 'recompile', 'build', 'latex', 'typst', 'pdf', 'typeset', t('Recompile PDF')],
          icon: <Icon name="compile" size={16} />,
          run: () => latestRef.current.onCompileManuscript(),
        });
      }

      actions.push({
        kind: 'action',
        value: 'action:open-source',
        title: t('Open source editor'),
        description: activeTask && activeTaskHasSource ? activeTask.title : t('Manuscript'),
        searchTerms: ['source', 'editor', 'tex', 'latex', 'typst', 'markdown', 'code', t('Open source editor')],
        icon: <Icon name="toolSource" size={16} />,
        run: () => latestRef.current.onOpenSource(),
      });

      if (skills.length > 0) {
        const skillSubmenu: CommandPaletteSubmenuItem = {
          kind: 'submenu',
          value: 'action:run-skill',
          title: t('Run skill'),
          placeholder: t('Search skills…'),
          searchTerms: ['skill', 'skills', 'slash', 'workflow', t('Run skill'), t('Skills')],
          icon: <Icon name="spark" size={16} />,
          groups: [
            {
              value: 'skills',
              label: t('Skills'),
              items: skills.map(skill => {
                const label = skillName(skill);
                return {
                  kind: 'action',
                  value: `skill:${skill.id}`,
                  title: label,
                  description: skill.description || `/${skill.name}`,
                  descriptionBelow: Boolean(skill.description),
                  searchTerms: [label, skill.name, `/${skill.name}`, skill.description || ''].filter(Boolean),
                  icon: <Icon name={skill.icon || 'spark'} size={16} />,
                  run: () => latestRef.current.onSelectSkill(skill),
                };
              }),
            },
          ],
        };
        actions.push(skillSubmenu);
      }

      actions.push({
        kind: 'action',
        value: 'action:switch-model',
        title: t('Switch model'),
        searchTerms: ['model', 'agent', 'provider', 'codex', 'claude', 'writer', t('Switch model')],
        icon: <Icon name="terminal" size={16} />,
        shortcut: pickerToggleShortcutLabel(),
        run: () => latestRef.current.onOpenModelPicker('toggle'),
      });

      if (noteCount > 0) {
        actions.push({
          kind: 'action',
          value: 'action:my-notes',
          title: t('Open My notes'),
          searchTerms: ['notes', 'annotations', 'highlights', 'comments', 'pdf', t('My notes'), t('Open My notes')],
          icon: <Icon name="notes" size={16} />,
          titleTrailingContent: <span className="command-palette-badge">{noteCount}</span>,
          run: () => latestRef.current.onOpenMyNotes(),
        });
      }

      if (!project.origin) {
        if (page !== 'library' || activeTask) {
          actions.push({
            kind: 'action',
            value: 'action:library',
            title: t('Open Library'),
            searchTerms: ['library', 'references', 'bibliography', 'citations', 'bib', 'cited works', t('Library'), t('Open Library')],
            icon: <Icon name="library" size={16} />,
            titleTrailingContent: libraryProblemCount > 0 ? (
              <span className="command-palette-badge">{libraryProblemCount}</span>
            ) : undefined,
            run: () => latestRef.current.onOpenLibrary(),
          });
        }

        if (!isPlayground && !isMarkdownDoc) {
          actions.push({
            kind: 'action',
            value: 'action:check-citations',
            title: t('Check citations'),
            searchTerms: ['citations', 'verify', 'references', 'bibliography', 'check', t('Check citations')],
            icon: <Icon name="verify" size={16} />,
            run: () => latestRef.current.onCheckCitations(),
          });
        }

        if (gitAvailable && (page !== 'git' || activeTask)) {
          actions.push({
            kind: 'action',
            value: 'action:version-management',
            title: t('Open Version Management'),
            searchTerms: ['git', 'version', 'history', 'commit', 'diff', 'changes', 'compare', t('Version Management'), t('Open Version Management')],
            icon: <Icon name="restore" size={16} />,
            titleTrailingContent: gitChangedCount > 0 ? (
              <span className="command-palette-badge">{gitChangedCount}</span>
            ) : undefined,
            run: () => latestRef.current.onOpenGit(),
          });
        }
      }
    }

    // 2. Compact submenus for PDF/export/sync, Documents, and View & layout
    // (keeps root Actions scannable while every child action remains searchable at root & ">" mode)
    if (project) {
      const pdfShareItems: CommandPaletteActionItem[] = [];
      if (isMarkdownDoc) {
        pdfShareItems.push({
          kind: 'action',
          value: 'pdf-share:print',
          title: t('Print or save as PDF'),
          searchTerms: ['print', 'pdf', 'export', 'save', t('Print or save as PDF')],
          icon: <Icon name="print" size={16} />,
          run: () => latestRef.current.onPrintDocument(),
        });
      } else if (pdfKey) {
        pdfShareItems.push(
          {
            kind: 'action',
            value: 'pdf-share:open-pdf',
            title: t('Open PDF'),
            searchTerms: ['open pdf', 'preview', 'new tab', 'external', t('Open PDF')],
            icon: <Icon name="external" size={16} />,
            run: () => latestRef.current.onOpenPdfTab(),
          },
          {
            kind: 'action',
            value: 'pdf-share:export-pdf-notes',
            title: t('Export PDF with notes'),
            searchTerms: ['export', 'pdf', 'notes', 'annotations', 'download', 'share', t('Export PDF with notes')],
            icon: <Icon name="notes" size={16} />,
            disabled: !hasPdfNotes,
            description: !hasPdfNotes ? t('No notes on this PDF yet') : undefined,
            descriptionBelow: !hasPdfNotes,
            run: () => latestRef.current.onExportPdf(true),
          },
          {
            kind: 'action',
            value: 'pdf-share:export-pdf',
            title: t('Export PDF'),
            searchTerms: ['export', 'download', 'pdf', 'save', t('Export PDF')],
            icon: <Icon name="download" size={16} />,
            run: () => latestRef.current.onExportPdf(false),
          },
        );
        if (!isPlayground) {
          pdfShareItems.push({
            kind: 'action',
            value: 'pdf-share:import-pdf-notes',
            title: t('Import notes from PDF…'),
            searchTerms: ['import', 'pdf', 'notes', 'annotations', 'reviewer', 'comments', t('Import notes from PDF…')],
            icon: <Icon name="upload" size={16} />,
            run: () => latestRef.current.onImportPdfNotes(),
          });
        }
      }
      if (canSyncOverleaf || overleafLinked) {
        pdfShareItems.push({
          kind: 'action',
          value: 'pdf-share:overleaf',
          title: overleafLinked ? t('Overleaf sync…') : t('Sync with Overleaf…'),
          searchTerms: ['overleaf', 'sync', 'push', 'pull', 'coauthor', t('Overleaf sync…'), t('Sync with Overleaf…')],
          icon: <BrandIcon name="overleaf" size={16} />,
          run: () => latestRef.current.onOpenOverleaf(),
        });
      }
      if (pdfShareItems.length > 0) {
        actions.push({
          kind: 'submenu',
          value: 'action:pdf-sharing',
          title: t('PDF and sharing'),
          placeholder: t('Search PDF and sharing…'),
          searchTerms: ['pdf', 'export', 'import', 'share', 'overleaf', 'print', 'notes', t('PDF and sharing')],
          icon: <Icon name="share" size={16} />,
          groups: [{ value: 'pdf-sharing', label: t('PDF and sharing'), items: pdfShareItems }],
        });
      }
    }

    if (!singlePaper) {
      const switchDocumentItems: CommandPaletteActionItem[] = projects.map(item => ({
        kind: 'action',
        value: `document:${item.id}`,
        title: item.name,
        description: shortPath(item.path),
        searchTerms: [item.name, item.path, shortPath(item.path)],
        icon: <Icon name={item.origin ? 'paper' : 'pdf'} size={16} />,
        titleTrailingContent: item.id === project?.id ? (
          <span className="command-palette-current">{t('Current')}</span>
        ) : undefined,
        run: () => latestRef.current.onSelectProject(item.id),
      }));

      const documentActionItems: CommandPaletteActionItem[] = [
        {
          kind: 'action',
          value: 'doc-action:new-document',
          title: t('New document…'),
          searchTerms: ['new document', 'new paper', 'create', 'latex', 'typst', t('New document…')],
          icon: <Icon name="plus" size={16} />,
          run: () => latestRef.current.onCreateDocument(),
        },
        {
          kind: 'action',
          value: 'doc-action:templates',
          title: t('Browse templates…'),
          searchTerms: ['templates', 'arxiv', 'neurips', 'icml', 'ieee', 'typst universe', t('Browse templates…')],
          icon: <Icon name="layers" size={16} />,
          run: () => latestRef.current.onBrowseTemplates(),
        },
        {
          kind: 'action',
          value: 'doc-action:import-document',
          title: t('Import or open'),
          searchTerms: ['import', 'open', 'folder', 'archive', 'zip', 'markdown', t('Import or open')],
          icon: <Icon name="folderPlus" size={16} />,
          run: () => latestRef.current.onImportDocument(),
        },
      ];

      actions.push({
        kind: 'submenu',
        value: 'action:switch-document',
        title: t('Switch document'),
        placeholder: t('Search documents…'),
        excludeFromNestedSearch: true,
        searchTerms: ['document', 'paper', 'project', 'switch', 'new document', 'templates', 'import', t('Switch document')],
        icon: <Icon name="folder" size={16} />,
        groups: [
          ...(switchDocumentItems.length > 0
            ? [{ value: 'documents', label: t('Documents'), items: switchDocumentItems }]
            : []),
          { value: 'document-actions', label: t('Actions'), items: documentActionItems },
        ],
      });
    }

    const viewLayoutItems: CommandPaletteActionItem[] = [];
    if (project) {
      viewLayoutItems.push({
        kind: 'action',
        value: 'view:permissions',
        title: t('Change permissions'),
        searchTerms: ['permissions', 'supervised', 'auto', 'full access', 'workspace access', t('Change permissions')],
        icon: <Icon name="shield" size={16} />,
        shortcut: permissionsShortcutLabel(),
        run: () => latestRef.current.onOpenModelPicker('permissions'),
      });
    }
    if (!mobile) {
      viewLayoutItems.push({
        kind: 'action',
        value: 'view:toggle-sidebar',
        title: sidebarVisible ? t('Hide task list') : t('Show task list'),
        searchTerms: ['sidebar', 'task list', 'toggle', 'hide', 'show', t('Hide task list'), t('Show task list')],
        icon: <Icon name="sidebar" size={16} />,
        run: () => latestRef.current.onToggleSidebar(),
      });
      if (panelsShown) {
        viewLayoutItems.push(
          {
            kind: 'action',
            value: 'view:toggle-panels',
            title: panelsHidden ? t('Show panels') : t('Hide panels'),
            searchTerms: ['panels', 'focus mode', 'full pdf', 'hide', 'show', t('Show panels'), t('Hide panels')],
            icon: <Icon name={panelsHidden ? 'panelExpand' : 'panelCollapse'} size={16} />,
            run: () => latestRef.current.onTogglePanels(),
          },
          {
            kind: 'action',
            value: 'view:reset-panels',
            title: t('Reset panel layout'),
            searchTerms: ['reset', 'layout', 'panels', 'dock', 'tabs', t('Reset panel layout')],
            icon: <Icon name="split" size={16} />,
            run: () => latestRef.current.onResetPanels(),
          },
        );
      }
    }
    if (viewLayoutItems.length > 0) {
      actions.push({
        kind: 'submenu',
        value: 'action:view-layout',
        title: t('View and layout'),
        placeholder: t('Search view options…'),
        searchTerms: ['view', 'layout', 'sidebar', 'panels', 'focus', 'permissions', t('View and layout')],
        icon: <Icon name="split" size={16} />,
        groups: [{ value: 'view-layout', label: t('View and layout'), items: viewLayoutItems }],
      });
    }

    // 3. Theme & Appearance submenus (exact T3 Code counterpart + exact AppearanceSettings selection logic)
    const activeLightId = activePresetForMode(appearance, 'light', customThemes);
    const activeDarkId = activePresetForMode(appearance, 'dark', customThemes);
    const activePresetId = resolvedTheme === 'dark' ? activeDarkId : activeLightId;

    const selectThemePreset = (id: string, hasLight: boolean, hasDark: boolean) => {
      const cur = latestRef.current;
      if (hasLight && hasDark) {
        cur.onSetAppearance({
          ...cur.appearance,
          preset: id,
          presets: undefined,
          accent: 'default',
          colors: { light: {}, dark: {} },
        });
        return;
      }
      const onlyMode: ColorMode = hasLight ? 'light' : 'dark';
      const otherMode: ColorMode = onlyMode === 'light' ? 'dark' : 'light';
      const otherId = otherMode === 'light'
        ? activePresetForMode(cur.appearance, 'light', cur.customThemes)
        : activePresetForMode(cur.appearance, 'dark', cur.customThemes);
      cur.onSetAppearance({
        ...cur.appearance,
        preset: onlyMode === cur.resolvedTheme ? id : cur.appearance.preset,
        presets: { [onlyMode]: id, [otherMode]: otherId },
        accent: 'default',
        colors: { ...cur.appearance.colors, [onlyMode]: {} },
      });
      if (cur.theme !== 'system' && cur.theme !== onlyMode) cur.onSetTheme(onlyMode);
    };

    const builtInThemeItems: CommandPaletteActionItem[] = PRESET_IDS.map(id => {
      const spec = PRESETS[id];
      const label = presetLabel(id);
      const isCurrent = activePresetId === id;
      return {
        kind: 'action',
        value: `theme:${id}`,
        title: label,
        searchTerms: [label, id, 'theme', 'palette', 'color'],
        icon: <Icon name="palette" size={16} />,
        titleTrailingContent: (
          <>
            {isCurrent && <span className="command-palette-current">{t('Current')}</span>}
            <span className="command-palette-swatches" aria-hidden="true">
              <FlatThemeSwatch
                bg={spec.light.preview.canvas}
                accent={spec.light.preview.accent}
                primary={spec.light.preview.action}
                className="command-palette-swatch"
              />
              <FlatThemeSwatch
                bg={spec.dark.preview.canvas}
                accent={spec.dark.preview.accent}
                primary={spec.dark.preview.action}
                className="command-palette-swatch"
              />
            </span>
          </>
        ),
        run: () => selectThemePreset(id, true, true),
      };
    });

    const customThemeItems: CommandPaletteActionItem[] = customThemes.map(custom => {
      const isCurrent = activePresetId === custom.id;
      const singleMode = custom.light && !custom.dark ? 'light' : custom.dark && !custom.light ? 'dark' : null;
      return {
        kind: 'action',
        value: `theme:custom:${custom.id}`,
        title: custom.name,
        description:
          singleMode === 'light'
            ? t('Light only')
            : singleMode === 'dark'
              ? t('Dark only')
              : undefined,
        searchTerms: [custom.name, custom.id, 'custom', 'theme', 'palette'],
        icon: <Icon name="palette" size={16} />,
        titleTrailingContent: (
          <>
            {isCurrent && <span className="command-palette-current">{t('Current')}</span>}
            <span className="command-palette-swatches" aria-hidden="true">
              {custom.light && (
                <FlatThemeSwatch
                  bg={custom.light.bg}
                  accent={custom.light.accent}
                  primary={custom.light.accent}
                  className="command-palette-swatch"
                />
              )}
              {custom.dark && (
                <FlatThemeSwatch
                  bg={custom.dark.bg}
                  accent={custom.dark.accent}
                  primary={custom.dark.accent}
                  className="command-palette-swatch"
                />
              )}
            </span>
          </>
        ),
        run: () => selectThemePreset(custom.id, Boolean(custom.light), Boolean(custom.dark)),
      };
    });

    actions.push({
      kind: 'submenu',
      value: 'action:change-theme',
      title: t('Change theme'),
      placeholder: t('Search themes…'),
      searchTerms: ['change theme', 'theme', 'colors', 'palette', 'appearance', t('Change theme')],
      icon: <Icon name="palette" size={16} />,
      groups: [
        {
          value: 'themes',
          label: t('Change theme'),
          items: [...builtInThemeItems, ...customThemeItems],
        },
      ],
    });

    const appearanceModes: { mode: Theme; label: string; icon: string; keywords: string[] }[] = [
      { mode: 'system', label: t('System'), icon: 'monitor', keywords: ['system', 'auto', 'appearance', t('System')] },
      { mode: 'light', label: t('Light'), icon: 'sun', keywords: ['light', 'day', 'appearance', t('Light')] },
      { mode: 'dark', label: t('Dark'), icon: 'moon', keywords: ['dark', 'night', 'oled', 'appearance', t('Dark')] },
    ];
    actions.push({
      kind: 'submenu',
      value: 'action:change-appearance',
      title: t('Change appearance'),
      placeholder: t('Search appearance…'),
      searchTerms: ['change appearance', 'light', 'dark', 'system', 'mode', t('Change appearance')],
      icon: <Icon name="monitor" size={16} />,
      groups: [
        {
          value: 'appearance',
          label: t('Change appearance'),
          items: appearanceModes.map(option => ({
            kind: 'action',
            value: `appearance:${option.mode}`,
            title: option.label,
            searchTerms: option.keywords,
            icon: <Icon name={option.icon} size={16} />,
            titleTrailingContent: theme === option.mode ? (
              <span className="command-palette-current">{t('Current')}</span>
            ) : undefined,
            run: () => latestRef.current.onSetTheme(option.mode),
          })),
        },
      ],
    });

    if (!isPlayground) {
      actions.push({
        kind: 'action',
        value: 'action:settings',
        title: t('Open settings'),
        searchTerms: ['settings', 'preferences', 'configuration', 'shortcuts', t('Settings'), t('Open settings')],
        icon: <Icon name="settings" size={16} />,
        run: () => latestRef.current.onOpenSettings('general'),
      });
    }

    // 4. Recent tasks (pinned first, then MRU — matching sidebar order)
    const pinRank = (id: string) => pinOrder.get(id) ?? pinOrder.size;
    const activeTasksList = [...tasks]
      .filter(row => row.status !== 'deleting' && !row.archivedAt)
      .sort((a, b) => pinRank(a.id) - pinRank(b.id) || b.updatedAt - a.updatedAt);

    const toTaskItem = (row: Task, prefix: string): CommandPaletteActionItem => {
      const pending = row.review?.counts?.pending ?? 0;
      const isCurrent = row.id === activeTask?.id;
      const isPinned = !row.archivedAt && pinOrder.has(row.id);
      const brandLabel = row.agent && isAgentId(row.agent) ? agentLabel(row.agent) : '';
      return {
        kind: 'action',
        value: `${prefix}:${row.id}`,
        title: row.title,
        description: row.archivedAt
          ? t('Archived')
          : isCurrent
            ? t('Current')
            : isPinned
              ? t('Pinned')
              : undefined,
        searchTerms: [
          row.title,
          row.instructions || '',
          brandLabel,
          row.archivedAt ? 'archived' : '',
          isPinned ? 'pinned' : '',
        ].filter(Boolean),
        icon: taskIcon(row),
        timestamp: formatAgo(row.updatedAt),
        titleTrailingContent: pending > 0 ? (
          <span
            className="command-palette-badge"
            title={tn(pending, '{n} change to decide', '{n} changes to decide')}
          >
            {pending}
          </span>
        ) : undefined,
        run: () => latestRef.current.onSwitchWorkspace(row.id, false, Boolean(row.archivedAt)),
      };
    };

    const recentTaskItems = activeTasksList
      .slice(0, RECENT_TASK_LIMIT)
      .map(row => toTaskItem(row, 'recent-task'));

    const rootGroups: CommandPaletteGroup[] = [
      { value: 'actions', label: t('Actions'), items: actions },
      ...(recentTaskItems.length > 0
        ? [{ value: 'recent-tasks', label: t('Recent tasks'), items: recentTaskItems }]
        : []),
    ];

    // 5. Search-only groups (shown when typing — exact T3 pattern)
    const allTasksItems = [...tasks]
      .filter(row => row.status !== 'deleting')
      .sort(
        (a, b) =>
          Number(Boolean(a.archivedAt)) - Number(Boolean(b.archivedAt)) ||
          pinRank(a.id) - pinRank(b.id) ||
          b.updatedAt - a.updatedAt,
      )
      .map(row => toTaskItem(row, 'task'));

    const documentSearchItems: CommandPaletteActionItem[] = singlePaper
      ? []
      : projects.map(item => ({
          kind: 'action',
          value: `search-document:${item.id}`,
          title: item.name,
          description: shortPath(item.path),
          searchTerms: [item.name, item.path, shortPath(item.path)],
          icon: <Icon name={item.origin ? 'paper' : 'pdf'} size={16} />,
          titleTrailingContent: item.id === project?.id ? (
            <span className="command-palette-current">{t('Current')}</span>
          ) : undefined,
          run: () => latestRef.current.onSelectProject(item.id),
        }));

    const showAgentsPage = !(hosted && singleAgent);
    const settingsEntries: {
      page: SettingsInitialPage;
      label: string;
      section: string;
      keywords: string[];
      show?: boolean;
    }[] = [
      {
        page: 'general',
        label: t('General'),
        section: t('Personal'),
        keywords: ['general', 'language', 'notifications', 'send key', 'queue', 'steer', 'updates', t('Language'), t('Notifications')],
      },
      {
        page: 'appearance',
        label: t('Appearance'),
        section: t('Personal'),
        keywords: ['appearance', 'theme', 'dark', 'light', 'font size', 'interface size', 'open vsx', t('Appearance'), t('Interface size')],
      },
      {
        page: 'shortcuts',
        label: t('Keyboard shortcuts'),
        section: t('Personal'),
        keywords: ['shortcuts', 'keybindings', 'hotkeys', 'keyboard', t('Keyboard shortcuts')],
      },
      {
        page: 'review',
        label: t('Review preferences'),
        section: t('Writing and review'),
        keywords: ['review', 'references', 'indirect changes', 'alternatives', t('Review preferences')],
      },
      {
        page: 'quickNotes',
        label: t('Quick notes'),
        section: t('Writing and review'),
        keywords: ['quick notes', 'magic pen', 'stamps', t('Quick notes')],
      },
      {
        page: 'skills',
        label: t('Skills'),
        section: t('Writing and review'),
        keywords: ['skills', 'slash commands', 'prompts', t('Skills')],
      },
      {
        page: 'memory',
        label: t('Memory'),
        section: t('Writing and review'),
        keywords: ['memory', 'writing memory', 'coauthors', 'preferences', t('Memory')],
      },
      {
        page: 'git',
        label: 'Git',
        section: hosted ? t('Tools') : t('Runtime'),
        keywords: ['git', 'version history', 'commit', 'conflict', t('Version history')],
      },
      {
        page: 'agents',
        label: t('Agents'),
        section: hosted ? t('Tools') : t('Runtime'),
        keywords: ['agents', 'models', 'codex', 'claude', 'writer', 'api key', 'favorites', t('Agents')],
        show: showAgentsPage,
      },
      {
        page: 'latex',
        label: 'LaTeX',
        section: t('Runtime'),
        keywords: ['latex', 'tex', 'texlive', 'mactex', 'miktex', 'compiler'],
        show: !hosted,
      },
      {
        page: 'overleaf',
        label: 'Overleaf',
        section: hosted ? t('Tools') : t('Runtime'),
        keywords: ['overleaf', 'sync', 'account'],
      },
      {
        page: 'library',
        label: t('Library'),
        section: hosted ? t('Tools') : t('Runtime'),
        keywords: ['library', 'openalex', 'zotero', 'api key', 'better bibtex', 'pdf', t('Library')],
      },
      {
        page: 'connect',
        label: 'Papilot Connect',
        section: t('Personal'),
        keywords: ['connect', 'remote', 'sync', 'tunnel', 'devices', 'account'],
        show: showConnectSettings,
      },
      {
        page: 'statistics',
        label: t('Statistics'),
        section: t('Application'),
        keywords: ['statistics', 'usage', 'tokens', 'spend', 'analytics', t('Statistics')],
        show: showStatisticsSettings,
      },
      {
        page: 'experiments',
        label: t('Experiments'),
        section: t('Application'),
        keywords: ['experiments', 'typeless', 'phitex', 'collaboration', 'chatgpt pro', t('Experiments')],
        show: showExperimentsSettings,
      },
      {
        page: 'about',
        label: t('About Papilot'),
        section: t('Application'),
        keywords: ['about', 'version', 'licenses', t('About Papilot')],
      },
    ];

    const settingsSearchItems: CommandPaletteActionItem[] = isPlayground
      ? []
      : [
          ...settingsEntries
            .filter(entry => entry.show !== false)
            .map(entry => ({
              kind: 'action' as const,
              value: `setting:${entry.page}`,
              title: entry.label,
              description: entry.section,
              searchTerms: [entry.label, entry.section, ...entry.keywords],
              icon: <Icon name="settings" size={16} />,
              run: () => latestRef.current.onOpenSettings(entry.page),
            })),
          ...(!hosted && input.onOpenSetupGuide
            ? [{
                kind: 'action' as const,
                value: 'setting:setup-guide',
                title: t('Open setup guide'),
                description: t('Personal'),
                searchTerms: ['setup', 'wizard', 'onboarding', 'welcome', t('Setup guide'), t('Open setup guide')],
                icon: <Icon name="sparkles" size={16} />,
                run: () => latestRef.current.onOpenSetupGuide?.(),
              }]
            : []),
        ];

    const searchOnlyGroups: CommandPaletteGroup[] = [
      ...(allTasksItems.length > 0
        ? [{ value: 'tasks-search', label: t('Tasks'), items: allTasksItems }]
        : []),
      ...(documentSearchItems.length > 0
        ? [{ value: 'documents-search', label: t('Documents'), items: documentSearchItems }]
        : []),
      ...(settingsSearchItems.length > 0
        ? [{ value: 'settings-search', label: t('Settings'), items: settingsSearchItems }]
        : []),
    ];

    return { rootGroups, searchOnlyGroups };
  }, [
    uiLanguage,
    input.project,
    input.projects,
    input.singlePaper,
    input.singleAgent,
    input.tasks,
    input.pinnedTaskIds,
    input.activeTask,
    input.activeTaskRunning,
    input.activeTaskHasSource,
    input.canRegenerateComparison,
    input.page,
    input.manuscriptOpen,
    input.isMarkdownDoc,
    input.isPlayground,
    input.hosted,
    input.showConnectSettings,
    input.showStatisticsSettings,
    input.showExperimentsSettings,
    input.online,
    input.gitAvailable,
    input.gitChangedCount,
    input.libraryProblemCount,
    input.buildProblemCount,
    input.noteCount,
    input.hasPdfNotes,
    input.canSyncOverleaf,
    input.overleafLinked,
    input.pdfKey,
    input.skills,
    input.sidebarVisible,
    input.panelsShown,
    input.panelsHidden,
    input.mobile,
    input.theme,
    input.resolvedTheme,
    input.appearance,
    input.customThemes,
    Boolean(input.onOpenSetupGuide),
  ]);
}
