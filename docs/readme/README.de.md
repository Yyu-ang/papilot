<div align="center">

<img src="../assets/wordmark.svg#gh-light-mode-only" width="220" height="69" alt="Papilot"><img src="../assets/wordmark-dark.svg#gh-dark-mode-only" width="220" height="69" alt="Papilot"><br>**KI-LaTeX-Editor der nächsten Generation**

<h3>Kein&nbsp;<code>.tex</code>&nbsp;lesen&nbsp;oder&nbsp;schreiben&emsp; Arbeiten&nbsp;Sie&nbsp;einfach&nbsp;am&nbsp;<img src="../assets/pdf.svg" width="17" height="24" align="absmiddle" alt="PDF"></h3>

<a href="https://papilot.ai"><b>papilot.ai</b></a>&emsp;<a href="https://papilot.ai/demo">Online-Demo</a>&emsp;<a href="#get-started">Erste Schritte</a>&emsp;<a href="#agents">Agenten</a>&emsp;<a href="#how-it-works">Funktionsweise</a>

<!-- BEGIN BADGES -->
[![License: MIT](https://img.shields.io/github/license/PapilotAI/papilot?style=flat&color=22c55e)](../../LICENSE)
[![CI](https://img.shields.io/github/actions/workflow/status/PapilotAI/papilot/ci.yml?branch=main&style=flat&label=CI)](https://github.com/PapilotAI/papilot/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/PapilotAI/papilot?style=flat&label=release&color=0969da)](https://github.com/PapilotAI/papilot/releases/latest)
[![GitHub total downloads](https://img.shields.io/github/downloads/PapilotAI/papilot/total?style=flat&logo=github&label=downloads&color=0969da)](https://github.com/PapilotAI/papilot/releases)
[![npm monthly downloads](https://img.shields.io/npm/dm/papilot?style=flat&logo=npm&label=downloads&color=cb3837)](https://www.npmjs.com/package/papilot)
[![GitHub stars](https://img.shields.io/github/stars/PapilotAI/papilot?style=flat&logo=github&label=stars&color=0969da)](https://github.com/PapilotAI/papilot/stargazers)
[![Discord](https://img.shields.io/badge/Discord-Join%20us-5865F2?style=flat&logo=discord&logoColor=white)](https://discord.gg/WdgZDDAvwj)
<!-- END BADGES -->

<p data-language-switcher><sub><a href="../../README.md">English</a>&emsp;<a href="README.zh-CN.md">简体中文</a>&emsp;<a href="README.zh-Hant.md">繁體中文</a>&emsp;<a href="README.ja.md">日本語</a>&emsp;<a href="README.ko.md">한국어</a>&emsp;<a href="README.de.md">Deutsch</a>&emsp;<a href="README.fr.md">Français</a>&emsp;<a href="README.es.md">Español</a>&emsp;<a href="README.pt.md">Português</a>&emsp;<a href="README.it.md">Italiano</a>&emsp;<a href="README.sv.md">Svenska</a></sub></p>

</div>

<p align="center">
<a href="https://papilot.ai">
<picture>
  <source media="(prefers-color-scheme: dark) and (max-width: 600px)" srcset="../assets/readme-showcase/hero-compact-dark.png">
  <source media="(prefers-color-scheme: dark)" srcset="../assets/readme-showcase/hero-dark.png">
  <source media="(max-width: 600px)" srcset="../assets/readme-showcase/hero-compact.png">
  <img src="../assets/readme-showcase/hero.png" alt="Papilot zeigt eine KI-Änderung als gesetzten Vorher-Nachher-Vergleich im PDF, mit Annehmen, Ablehnen und Kommentieren." width="900">
</picture>
</a>
</p>

<a id="features"></a>

<a id="why-papilot"></a>

## Warum Papilot

<table>
<tr>
<td width="50%" valign="top">
<picture><source media="(prefers-color-scheme: dark)" srcset="../assets/readme-showcase/why-annotate-dark.png"><img src="../assets/readme-showcase/why-annotate.png" alt="Ein Satz und eine Abbildung im PDF eingerahmt, jeweils mit einer Anmerkung für den Agenten." width="100%"></picture><br>
<b>Direkt auf die Seite zeigen</b><br>
Markieren Sie einen Satz oder rahmen Sie eine Gleichung oder Abbildung ein und beschreiben Sie die gewünschte Änderung. Ihr Agent erhält exakt die zugehörigen Quellzeilen – unabhängig davon, in welcher Datei sie liegen.
</td>
<td width="50%" valign="top">
<picture><source media="(prefers-color-scheme: dark)" srcset="../assets/readme-showcase/why-review-dark.png"><img src="../assets/readme-showcase/why-review.png" alt="Eine fertig gesetzte Änderung im Vorher-Nachher-Vergleich, mit Annehmen, Ablehnen und Kommentieren." width="100%"></picture><br>
<b>Jede Änderung fertig gesetzt überprüfen</b><br>
Jede Bearbeitung erscheint als Vorher-Nachher-Ansicht direkt im PDF oder auf der gerenderten Seite. Sie können Änderungen annehmen, ablehnen oder kommentieren – nichts gelangt in Ihr Dokument, bevor Sie es annehmen.
</td>
</tr>
<tr>
<td width="50%" valign="top">
<picture><source media="(prefers-color-scheme: dark)" srcset="../assets/readme-showcase/why-overleaf-dark.png"><img src="../assets/readme-showcase/why-overleaf.png" alt="Papilot und Overleaf nebeneinander, in Echtzeit in beide Richtungen synchronisiert, mit den Cursorn der Koautoren in Overleaf." width="100%"></picture><br>
<b><picture><source media="(prefers-color-scheme: dark)" srcset="../assets/readme-icons/overleaf-dark.svg"><img src="../assets/readme-icons/overleaf.svg" width="16" height="16" align="absmiddle" alt=""></picture>&nbsp;Live-Synchronisierung mit Overleaf</b><br>
Koautoren schreiben wie gewohnt in Overleaf weiter. Ihre angenommenen Änderungen kommen dort innerhalb einer Sekunde an, und deren Bearbeitungen erscheinen namentlich gekennzeichnet in Ihren Dateien und im PDF.
</td>
<td width="50%" valign="top">
<picture><source media="(prefers-color-scheme: dark)" srcset="../assets/readme-showcase/why-agents-dark.png"><img src="../assets/readme-showcase/why-agents.png" alt="Das Modellmenü unterhalb des Chats mit Modellen von Codex, Claude und GLM." width="100%"></picture><br>
<b>Jeder Agent, jedes Modell</b><br>
Wählen Sie unterhalb des Chats ein Modell eines beliebigen verbundenen Agenten aus. Wechseln Sie zu einem anderen Agenten, führt Papilot Ihre Anfrage direkt mit diesem erneut aus.
</td>
</tr>
<tr>
<td width="50%" valign="top">
<picture><source media="(prefers-color-scheme: dark)" srcset="../assets/readme-showcase/why-record-dark.png"><img src="../assets/readme-showcase/why-record.png" alt="Angenommene Änderungen mit Commit-Nachricht committet und gepusht in der Versionshistorie." width="100%"></picture><br>
<b>Jede Änderung nachvollziehbar festgehalten</b><br>
Jede Aufgabe läuft in einem eigenen Git-Arbeitsbaum, getrennt von Ihren Dateien. Das Committen angenommener Änderungen erfolgt als separater Schritt, sodass jede Änderung dauerhaft in Ihrer Git-Historie erhalten bleibt.
</td>
<td width="50%" valign="top">
<picture><source media="(prefers-color-scheme: dark)" srcset="../assets/readme-showcase/why-phone-dark.png"><img src="../assets/readme-showcase/why-phone.png" alt="Dieselbe Überprüfung auf einem Smartphone vor dem Desktop-Fenster." width="100%"></picture><br>
<b>Überprüfung auf dem Smartphone</b><br>
Öffnen Sie Papilot auf Ihrem Smartphone oder Tablet über <a href="../guide.md#remote-access-with-tailscale">Tailscale</a>, um unterwegs das PDF zu lesen, Stellen zu markieren und Änderungen anzunehmen.
</td>
</tr>
<tr>
<td colspan="2" valign="top">
<picture><source media="(prefers-color-scheme: dark)" srcset="../assets/readme-showcase/why-universe-dark.png"><img src="../assets/readme-showcase/why-universe.png" alt="Papilot Universe: LaTeX-Vorlagen für Abschlussarbeiten, Fachzeitschriften, Konferenzen, Lebensläufe und Poster." width="100%"></picture><br>
<b>Mit einer Vorlage starten</b><br>
<a href="https://papilot.ai/universe/">Papilot Universe</a> und <a href="https://typst.app/universe">Typst Universe</a> umfassen Vorlagen für Abschlussarbeiten, Fachzeitschriften und Konferenzen, Folien, Poster, Lebensläufe sowie Bücher und ordnen über 400 Konferenzen direkt die Vorlage zu, die in der jeweiligen Ausschreibung für Artikel gefordert wird. Wählen Sie eine Vorlage aus und Papilot erstellt das kompilierfertige Dokument.
</td>
</tr>
</table>

<a id="quick-start"></a>
<a id="get-started"></a>
<a id="downloads"></a>

<a id="get-started"></a>

## Erste Schritte

<p align="center">
<a href="https://papilot.ai/#download"><picture><source media="(prefers-color-scheme: dark) and (max-width: 600px)" srcset="../assets/readme-downloads/mac-compact-dark.png"><source media="(prefers-color-scheme: dark)" srcset="../assets/readme-downloads/mac-dark.png"><source media="(max-width: 600px)" srcset="../assets/readme-downloads/mac-compact.png"><img src="../assets/readme-downloads/mac.png" alt="Download für macOS: Apple Silicon und Intel, DMG, ZIP oder Homebrew." width="49%"></picture></a>
<a href="https://papilot.ai/#download"><picture><source media="(prefers-color-scheme: dark) and (max-width: 600px)" srcset="../assets/readme-downloads/windows-compact-dark.png"><source media="(prefers-color-scheme: dark)" srcset="../assets/readme-downloads/windows-dark.png"><source media="(max-width: 600px)" srcset="../assets/readme-downloads/windows-compact.png"><img src="../assets/readme-downloads/windows.png" alt="Download für Windows: x64-Installer, portable App oder Scoop." width="49%"></picture></a>
<a href="https://papilot.ai/#download"><picture><source media="(prefers-color-scheme: dark) and (max-width: 600px)" srcset="../assets/readme-downloads/linux-compact-dark.png"><source media="(prefers-color-scheme: dark)" srcset="../assets/readme-downloads/linux-dark.png"><source media="(max-width: 600px)" srcset="../assets/readme-downloads/linux-compact.png"><img src="../assets/readme-downloads/linux.png" alt="Download für Linux: AppImage, APT (.deb), AUR oder Nix." width="49%"></picture></a>
<a href="../guide.md#install-and-run"><picture><source media="(prefers-color-scheme: dark) and (max-width: 600px)" srcset="../assets/readme-downloads/terminal-compact-dark.png"><source media="(prefers-color-scheme: dark)" srcset="../assets/readme-downloads/terminal-dark.png"><source media="(max-width: 600px)" srcset="../assets/readme-downloads/terminal-compact.png"><img src="../assets/readme-downloads/terminal.png" alt="Installation im Terminal: npm install -g papilot, dann papilot demo. Erfordert Node.js 22.22+." width="49%"></picture></a>
</p>

<details>
<summary><picture><source media="(prefers-color-scheme: dark) and (max-width: 600px)" srcset="../assets/readme-downloads/pm-bar-compact-dark.png"><source media="(prefers-color-scheme: dark)" srcset="../assets/readme-downloads/pm-bar-dark.png"><source media="(max-width: 600px)" srcset="../assets/readme-downloads/pm-bar-compact.png"><img src="../assets/readme-downloads/pm-bar.png" alt="Paketmanager: Homebrew, Scoop, APT, AUR, Nix und npm — Installationsbefehle anzeigen" width="96%" align="absmiddle"></picture></summary>

<br>

<picture><source media="(prefers-color-scheme: dark)" srcset="../assets/readme-icons/homebrew-dark.svg"><img src="../assets/readme-icons/homebrew.svg" width="16" height="16" align="absmiddle" alt=""></picture>&nbsp;**macOS · [Homebrew](https://github.com/PapilotAI/homebrew-tap)**

```sh
brew tap PapilotAI/tap
brew trust PapilotAI/tap
brew install --cask PapilotAI/tap/papilot
```

<sub>Nicht signiert — beim ersten Start unter „Datenschutz &amp; Sicherheit“ erlauben (<a href="https://github.com/PapilotAI/homebrew-tap#gatekeeper-note">Details</a>).</sub>

<picture><source media="(prefers-color-scheme: dark)" srcset="../assets/readme-icons/scoop-dark.svg"><img src="../assets/readme-icons/scoop.svg" width="16" height="16" align="absmiddle" alt=""></picture>&nbsp;**Windows · [Scoop](https://github.com/PapilotAI/scoop-bucket)**

```powershell
scoop bucket add papilot https://github.com/PapilotAI/scoop-bucket
scoop install papilot/papilot
```

<sub>Jederzeit aktualisieren mit <code>scoop update papilot</code>.</sub>

<picture><source media="(prefers-color-scheme: dark)" srcset="../assets/readme-icons/debian-dark.svg"><img src="../assets/readme-icons/debian.svg" width="15" height="15" align="absmiddle" alt=""></picture>&nbsp;<picture><source media="(prefers-color-scheme: dark)" srcset="../assets/readme-icons/ubuntu-dark.svg"><img src="../assets/readme-icons/ubuntu.svg" width="15" height="15" align="absmiddle" alt=""></picture>&nbsp;**Debian / Ubuntu · [APT](../apt.md)**

```sh
curl -fsSL https://papilot.ai/apt/gpg.key | sudo gpg --dearmor -o /etc/apt/keyrings/papilot.gpg
echo "deb [arch=amd64 signed-by=/etc/apt/keyrings/papilot.gpg] https://papilot.ai/apt stable main" |
  sudo tee /etc/apt/sources.list.d/papilot.list
sudo apt update && sudo apt install papilot
```

<sub>Signiertes Repository — Fingerabdruck in der <a href="../apt.md">APT-Anleitung</a> überprüfen.</sub>

<picture><source media="(prefers-color-scheme: dark)" srcset="../assets/readme-icons/archlinux-dark.svg"><img src="../assets/readme-icons/archlinux.svg" width="15" height="15" align="absmiddle" alt=""></picture>&nbsp;**Arch Linux · [AUR](../aur.md)**

```sh
paru -S papilot-bin
```

<sub>Oder selbst mit <code>makepkg -si</code> bauen — siehe <a href="../aur.md">Arch-Anleitung</a>.</sub>

<picture><source media="(prefers-color-scheme: dark)" srcset="../assets/readme-icons/nixos-dark.svg"><img src="../assets/readme-icons/nixos.svg" width="15" height="15" align="absmiddle" alt=""></picture>&nbsp;**Nix · [Flake](../nix.md)**

```sh
nix run github:PapilotAI/papilot -- demo
```

<sub>Informationen zu Flakes, Profilen und Dev-Shells finden Sie in der <a href="../nix.md">Nix-Anleitung</a>.</sub>

<picture><source media="(prefers-color-scheme: dark)" srcset="../assets/readme-icons/npm-dark.svg"><img src="../assets/readme-icons/npm.svg" width="16" height="16" align="absmiddle" alt=""></picture>&nbsp;**Node.js CLI · [npm](https://www.npmjs.com/package/papilot)**

```sh
npm install -g papilot
papilot demo
```

<sub>Erfordert Node.js 22.22+ — siehe <a href="../guide.md#install-and-run">Installationsanleitung</a>.</sub>

</details>

<p align="center"><sub>Kostenlos und Open Source. Erfordert Git, eine TeX-Distribution und einen angemeldeten <a href="#agents">Agenten</a>.</sub></p>

<a id="agents"></a>

<a id="works-with-your-agent"></a>

## Funktioniert mit Ihrem Agenten

<p align="center">
  <a href="../guide.md#agents">
    <picture>
      <source media="(prefers-color-scheme: dark) and (max-width: 600px)" srcset="../assets/readme-agents/grid-compact-dark.png">
      <source media="(prefers-color-scheme: dark)" srcset="../assets/readme-agents/grid-dark.png">
      <source media="(max-width: 600px)" srcset="../assets/readme-agents/grid-compact.png">
      <img src="../assets/readme-agents/grid.png" alt="Papilot Writer, Codex, Claude, Cursor, GitHub Copilot, Grok, Antigravity, Kimi, GLM, ZCode, DeepSeek, Qwen, OpenCode, Qoder, CodeBuddy, Hermes, WorkBuddy und Pi" width="848">
    </picture>
  </a>
</p>

<p align="center"><sub>Nutzen Sie Ihr bestehendes Konto oder Ihren vorhandenen API-Schlüssel – oder verwenden Sie den integrierten Papilot Writer. <a href="../guide.md#agents">Einrichtung</a></sub></p>

<a id="how-it-works"></a>

<a id="how-it-works"></a>

## Funktionsweise

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark) and (max-width: 600px)" srcset="../assets/readme-showcase/flow-compact-dark.png">
    <source media="(prefers-color-scheme: dark)" srcset="../assets/readme-showcase/flow-dark.png">
    <source media="(max-width: 600px)" srcset="../assets/readme-showcase/flow-compact.png">
    <img src="../assets/readme-showcase/flow.png" alt="1. Dokument öffnen: einen Ordner, eine Markdown-Datei, ein Overleaf-Projekt oder eine Vorlage. 2. Stelle auf der Seite markieren. 3. Der Agent bearbeitet eine Kopie in seinem eigenen Git-Arbeitsbaum. 4. Fertig gesetzt ansehen: Der Satz wird zur Inferenzregel T-Abs, direkt auf der Seite dargestellt. 5. Sie entscheiden: annehmen, ablehnen oder für eine weitere Runde kommentieren. 6. Committen und synchronisieren: Änderungen werden in Ihre Dateien und die Git-Historie übernommen und bei Verknüpfung mit Overleaf synchronisiert." width="1000">
  </picture>
</p>

<a id="documentation-and-community"></a>

<a id="community"></a>

## Community

<p align="center">
<a href="https://github.com/PapilotAI/papilot/issues/new/choose"><picture><source media="(prefers-color-scheme: dark) and (max-width: 600px)" srcset="../assets/readme-community/issue-compact-dark.png"><source media="(prefers-color-scheme: dark)" srcset="../assets/readme-community/issue-dark.png"><source media="(max-width: 600px)" srcset="../assets/readme-community/issue-compact.png"><img src="../assets/readme-community/issue.png" alt="Fehler melden: Erstellen Sie ein Issue – auch eine grobe Beschreibung genügt." width="49%"></picture></a>
<a href="https://github.com/PapilotAI/papilot/discussions"><picture><source media="(prefers-color-scheme: dark) and (max-width: 600px)" srcset="../assets/readme-community/discussion-compact-dark.png"><source media="(prefers-color-scheme: dark)" srcset="../assets/readme-community/discussion-dark.png"><source media="(max-width: 600px)" srcset="../assets/readme-community/discussion-compact.png"><img src="../assets/readme-community/discussion.png" alt="Fragen stellen oder Ideen in Discussions teilen." width="49%"></picture></a>
<a href="https://discord.gg/WdgZDDAvwj"><picture><source media="(prefers-color-scheme: dark) and (max-width: 600px)" srcset="../assets/readme-community/discord-compact-dark.png"><source media="(prefers-color-scheme: dark)" srcset="../assets/readme-community/discord-dark.png"><source media="(max-width: 600px)" srcset="../assets/readme-community/discord-compact.png"><img src="../assets/readme-community/discord.png" alt="Auf Discord mit den Menschen chatten, die Papilot entwickeln und nutzen." width="49%"></picture></a>
<a href="../../.github/CONTRIBUTING.md"><picture><source media="(prefers-color-scheme: dark) and (max-width: 600px)" srcset="../assets/readme-community/contribute-compact-dark.png"><source media="(prefers-color-scheme: dark)" srcset="../assets/readme-community/contribute-dark.png"><source media="(max-width: 600px)" srcset="../assets/readme-community/contribute-compact.png"><img src="../assets/readme-community/contribute.png" alt="Mitwirken: Pull Requests sind willkommen – auch solche, die mit KI-Agenten erstellt wurden." width="49%"></picture></a>
</p>

Papilot wird regelmäßig aktualisiert: siehe [Änderungsprotokoll](../../CHANGELOG.md).

<a id="contributors"></a>

## Mitwirkende

<p>
  <a href="https://github.com/PapilotAI/papilot/graphs/contributors">
    <picture>
      <source media="(max-width: 600px)" srcset="https://papilot.ai/readme-contributors/compact.svg">
      <img src="https://papilot.ai/readme-contributors/desktop.svg" alt="Mitwirkende an Papilot">
    </picture>
  </a>
</p>

<a id="star-history"></a>

## Sternverlauf

Wenn Papilot Ihnen Zeit spart, hilft ein Stern anderen Forschenden, das Projekt zu finden.

<a href="https://www.star-history.com/?repos=papilotai%2Fpapilot&type=date&legend=bottom-right">
 <picture>
   <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/chart?repos=papilotai/papilot&type=date&theme=dark&legend=bottom-right" />
   <source media="(prefers-color-scheme: light)" srcset="https://api.star-history.com/chart?repos=papilotai/papilot&type=date&legend=bottom-right" />
   <img alt="Diagramm zum Sternverlauf" src="https://api.star-history.com/chart?repos=papilotai/papilot&type=date&legend=bottom-right" />
 </picture>
</a>

---

<p align="center"><sub><a href="../../LICENSE">MIT</a> © 2026 PapilotAI. Vielen Dank an unsere Freunde bei <a href="https://linux.do/">LINUX DO</a>.</sub></p>
