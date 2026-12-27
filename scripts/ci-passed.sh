#!/usr/bin/env bash
set -euo pipefail
[[ "${CHECK_RESULT:-}" == success ]] || exit 1
[[ "${SITE_RESULT:-}" == success ]] || exit 1
[[ "${REVIEW_RESULT:-}" == success ]] || exit 1
[[ "${INTERFACE_RESULT:-}" == success ]] || exit 1
[[ "${VSCODE_RESULT:-}" == success ]] || exit 1
[[ "${WINDOWS_RESULT:-}" == success ]] || exit 1
event=${GITHUB_EVENT_NAME:-}
if [[ "$event" == push && "${GITHUB_REF:-}" != refs/heads/main ]]; then event=workflow_call; fi
case "$event" in
  pull_request)
    if [[ "${REPOSITORY:-}" == "PapilotAI/papilot" ]]; then
      [[ "${DEPENDENCY_REVIEW_RESULT:-}" == success ]] || exit 1
    else
      # A fork has no dependency graph, so the check cannot run there.
      [[ "${DEPENDENCY_REVIEW_RESULT:-}" == skipped ]] || exit 1
    fi
    [[ "${CHANGES_RESULT:-}" == success ]] || exit 1
    case "${DESKTOP_SCOPE:-}" in
      none) [[ "${DESKTOP_RESULT:-}" == skipped ]] || exit 1 ;;
      quick|installers)
        [[ "${DESKTOP_RESULT:-}" == success && "${DESKTOP_VERIFIED:-}" == success ]] || exit 1 ;;
      *) exit 1 ;;
    esac ;;
  push)
    [[ "${DEPENDENCY_REVIEW_RESULT:-}" == skipped ]] || exit 1
    [[ "${CHANGES_RESULT:-}" == success ]] || exit 1
    case "${DESKTOP_SCOPE:-}" in
      none) [[ "${DESKTOP_RESULT:-}" == skipped ]] || exit 1 ;;
      quick|installers)
        [[ "${DESKTOP_RESULT:-}" == success && "${DESKTOP_VERIFIED:-}" == success ]] || exit 1 ;;
      *) exit 1 ;;
    esac ;;
  workflow_dispatch|workflow_call)
    [[ "${DEPENDENCY_REVIEW_RESULT:-}" == skipped && "${CHANGES_RESULT:-}" == skipped && "${DESKTOP_RESULT:-}" == skipped ]] || exit 1 ;;
  *) exit 1 ;;
esac
