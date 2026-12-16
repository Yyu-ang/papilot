<div align="center">

<img src="../assets/wordmark.svg#gh-light-mode-only" width="220" height="69" alt="Papilot"><img src="../assets/wordmark-dark.svg#gh-dark-mode-only" width="220" height="69" alt="Papilot"><br>**新一代 AI LaTeX 編輯器**

<h3>不必讀寫&nbsp;<code>.tex</code>&emsp;直接在&nbsp;<img src="../assets/pdf.svg" width="17" height="24" align="absmiddle" alt="PDF">&nbsp;上工作</h3>

<a href="https://papilot.ai"><b>papilot.ai</b></a>&emsp;<a href="https://papilot.ai/demo">線上試用</a>&emsp;<a href="#get-started">開始使用</a>&emsp;<a href="#agents">智慧代理</a>&emsp;<a href="#how-it-works">運作方式</a>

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
  <img src="../assets/readme-showcase/hero.png" alt="Papilot 在 PDF 上以排版後的前後對照呈現 AI 修改，並提供「接受」、「拒絕」與「留言」操作。" width="900">
</picture>
</a>
</p>

<a id="features"></a>

<a id="why-papilot"></a>

## 為什麼選擇 Papilot

<table>
<tr>
<td width="50%" valign="top">
<picture><source media="(prefers-color-scheme: dark)" srcset="../assets/readme-showcase/why-annotate-dark.png"><img src="../assets/readme-showcase/why-annotate.png" alt="在 PDF 上框選的一個句子與一張圖表，各自附有給智慧代理的註解。" width="100%"></picture><br>
<b>直接在頁面上標示</b><br>
選取句子，或框選公式與圖表，寫下應修改的內容。無論位於哪個檔案，您的智慧代理都能精確取得對應的原始碼行。
</td>
<td width="50%" valign="top">
<picture><source media="(prefers-color-scheme: dark)" srcset="../assets/readme-showcase/why-review-dark.png"><img src="../assets/readme-showcase/why-review.png" alt="以排版效果呈現修改前後的對照，並提供「接受」、「拒絕」與「留言」操作。" width="100%"></picture><br>
<b>以排版效果審閱每項變更</b><br>
每次編輯都會在 PDF 或渲染頁面上以修改前後的對照呈現。您可以接受、拒絕或留言；在您接受之前，任何變更都不會寫入您的文件。
</td>
</tr>
<tr>
<td width="50%" valign="top">
<picture><source media="(prefers-color-scheme: dark)" srcset="../assets/readme-showcase/why-overleaf-dark.png"><img src="../assets/readme-showcase/why-overleaf.png" alt="Papilot 與 Overleaf 並排顯示，雙向即時同步，Overleaf 中可見共同作者的游標。" width="100%"></picture><br>
<b><picture><source media="(prefers-color-scheme: dark)" srcset="../assets/readme-icons/overleaf-dark.svg"><img src="../assets/readme-icons/overleaf.svg" width="16" height="16" align="absmiddle" alt=""></picture>&nbsp;與 Overleaf 即時同步</b><br>
共同作者可繼續在 Overleaf 中撰寫。您接受的變更會在約一秒內同步給他們，而他們的修改也會附上各自的名字，寫入您的檔案與 PDF 中。
</td>
<td width="50%" valign="top">
<picture><source media="(prefers-color-scheme: dark)" srcset="../assets/readme-showcase/why-agents-dark.png"><img src="../assets/readme-showcase/why-agents.png" alt="對話框下方的模型選單，列出 Codex、Claude 與 GLM 的模型。" width="100%"></picture><br>
<b>任意智慧代理、任意模型</b><br>
在對話框下方從任何已連結的智慧代理中選擇模型。切換至另一個智慧代理時，Papilot 會改用該智慧代理重新執行您的請求。
</td>
</tr>
<tr>
<td width="50%" valign="top">
<picture><source media="(prefers-color-scheme: dark)" srcset="../assets/readme-showcase/why-record-dark.png"><img src="../assets/readme-showcase/why-record.png" alt="在版本紀錄中，已接受的變更附帶提交訊息完成提交並推送。" width="100%"></picture><br>
<b>每項變更皆有完整紀錄</b><br>
每項任務都在獨立的 Git 工作樹中執行，與您的檔案隔離。提交已接受的變更是獨立的步驟，且每項變更都會完整保留在您的 Git 歷史紀錄中。
</td>
<td width="50%" valign="top">
<picture><source media="(prefers-color-scheme: dark)" srcset="../assets/readme-showcase/why-phone-dark.png"><img src="../assets/readme-showcase/why-phone.png" alt="在桌面視窗前，手機上顯示相同的審閱畫面。" width="100%"></picture><br>
<b>在手機上審閱</b><br>
透過 <a href="../guide.md#remote-access-with-tailscale">Tailscale</a> 在手機或平板電腦上開啟 Papilot，即使不在書桌前，也能閱讀 PDF、標註內容並接受變更。
</td>
</tr>
<tr>
<td colspan="2" valign="top">
<picture><source media="(prefers-color-scheme: dark)" srcset="../assets/readme-showcase/why-universe-dark.png"><img src="../assets/readme-showcase/why-universe.png" alt="Papilot Universe：適用於學位論文、期刊、研討會、履歷與海報的 LaTeX 範本。" width="100%"></picture><br>
<b>從範本開始</b><br>
<a href="https://papilot.ai/universe/">Papilot Universe</a> 與 <a href="https://typst.app/universe">Typst Universe</a> 涵蓋學位論文、期刊與研討會套件、投影片、海報、履歷與書籍，並為超過 400 個研討會對應其論文徵稿所要求的範本。選定範本後，Papilot 即可建立文件並隨時編譯。
</td>
</tr>
</table>

<a id="quick-start"></a>
<a id="get-started"></a>
<a id="downloads"></a>

<a id="get-started"></a>

## 開始使用

<p align="center">
<a href="https://papilot.ai/#download"><picture><source media="(prefers-color-scheme: dark) and (max-width: 600px)" srcset="../assets/readme-downloads/mac-compact-dark.png"><source media="(prefers-color-scheme: dark)" srcset="../assets/readme-downloads/mac-dark.png"><source media="(max-width: 600px)" srcset="../assets/readme-downloads/mac-compact.png"><img src="../assets/readme-downloads/mac.png" alt="下載 macOS 版：支援 Apple silicon 與 Intel，提供 DMG、ZIP 或 Homebrew。" width="49%"></picture></a>
<a href="https://papilot.ai/#download"><picture><source media="(prefers-color-scheme: dark) and (max-width: 600px)" srcset="../assets/readme-downloads/windows-compact-dark.png"><source media="(prefers-color-scheme: dark)" srcset="../assets/readme-downloads/windows-dark.png"><source media="(max-width: 600px)" srcset="../assets/readme-downloads/windows-compact.png"><img src="../assets/readme-downloads/windows.png" alt="下載 Windows 版：提供 x64 安裝程式、免安裝版或 Scoop。" width="49%"></picture></a>
<a href="https://papilot.ai/#download"><picture><source media="(prefers-color-scheme: dark) and (max-width: 600px)" srcset="../assets/readme-downloads/linux-compact-dark.png"><source media="(prefers-color-scheme: dark)" srcset="../assets/readme-downloads/linux-dark.png"><source media="(max-width: 600px)" srcset="../assets/readme-downloads/linux-compact.png"><img src="../assets/readme-downloads/linux.png" alt="下載 Linux 版：提供 AppImage、APT (.deb)、AUR 或 Nix。" width="49%"></picture></a>
<a href="../guide.md#install-and-run"><picture><source media="(prefers-color-scheme: dark) and (max-width: 600px)" srcset="../assets/readme-downloads/terminal-compact-dark.png"><source media="(prefers-color-scheme: dark)" srcset="../assets/readme-downloads/terminal-dark.png"><source media="(max-width: 600px)" srcset="../assets/readme-downloads/terminal-compact.png"><img src="../assets/readme-downloads/terminal.png" alt="在終端機安裝：執行 npm install -g papilot，接著執行 papilot demo。需要 Node.js 22.22+。" width="49%"></picture></a>
</p>

<details>
<summary><picture><source media="(prefers-color-scheme: dark) and (max-width: 600px)" srcset="../assets/readme-downloads/pm-bar-compact-dark.png"><source media="(prefers-color-scheme: dark)" srcset="../assets/readme-downloads/pm-bar-dark.png"><source media="(max-width: 600px)" srcset="../assets/readme-downloads/pm-bar-compact.png"><img src="../assets/readme-downloads/pm-bar.png" alt="套件管理工具：Homebrew、Scoop、APT、AUR、Nix 與 npm — 顯示安裝指令" width="96%" align="absmiddle"></picture></summary>

<br>

<picture><source media="(prefers-color-scheme: dark)" srcset="../assets/readme-icons/homebrew-dark.svg"><img src="../assets/readme-icons/homebrew.svg" width="16" height="16" align="absmiddle" alt=""></picture>&nbsp;**macOS · [Homebrew](https://github.com/PapilotAI/homebrew-tap)**

```sh
brew tap PapilotAI/tap
brew trust PapilotAI/tap
brew install --cask PapilotAI/tap/papilot
```

<sub>未簽署 — 首次啟動時請於「隱私權與安全性」中允許執行（<a href="https://github.com/PapilotAI/homebrew-tap#gatekeeper-note">詳情</a>）。</sub>

<picture><source media="(prefers-color-scheme: dark)" srcset="../assets/readme-icons/scoop-dark.svg"><img src="../assets/readme-icons/scoop.svg" width="16" height="16" align="absmiddle" alt=""></picture>&nbsp;**Windows · [Scoop](https://github.com/PapilotAI/scoop-bucket)**

```powershell
scoop bucket add papilot https://github.com/PapilotAI/scoop-bucket
scoop install papilot/papilot
```

<sub>隨時可透過 <code>scoop update papilot</code> 升級。</sub>

<picture><source media="(prefers-color-scheme: dark)" srcset="../assets/readme-icons/debian-dark.svg"><img src="../assets/readme-icons/debian.svg" width="15" height="15" align="absmiddle" alt=""></picture>&nbsp;<picture><source media="(prefers-color-scheme: dark)" srcset="../assets/readme-icons/ubuntu-dark.svg"><img src="../assets/readme-icons/ubuntu.svg" width="15" height="15" align="absmiddle" alt=""></picture>&nbsp;**Debian / Ubuntu · [APT](../apt.md)**

```sh
curl -fsSL https://papilot.ai/apt/gpg.key | sudo gpg --dearmor -o /etc/apt/keyrings/papilot.gpg
echo "deb [arch=amd64 signed-by=/etc/apt/keyrings/papilot.gpg] https://papilot.ai/apt stable main" |
  sudo tee /etc/apt/sources.list.d/papilot.list
sudo apt update && sudo apt install papilot
```

<sub>已簽署套件庫 — 請參閱 <a href="../apt.md">APT 指南</a>驗證金鑰指紋。</sub>

<picture><source media="(prefers-color-scheme: dark)" srcset="../assets/readme-icons/archlinux-dark.svg"><img src="../assets/readme-icons/archlinux.svg" width="15" height="15" align="absmiddle" alt=""></picture>&nbsp;**Arch Linux · [AUR](../aur.md)**

```sh
paru -S papilot-bin
```

<sub>亦可透過 <code>makepkg -si</code> 建置 — 請參閱 <a href="../aur.md">Arch 指南</a>。</sub>

<picture><source media="(prefers-color-scheme: dark)" srcset="../assets/readme-icons/nixos-dark.svg"><img src="../assets/readme-icons/nixos.svg" width="15" height="15" align="absmiddle" alt=""></picture>&nbsp;**Nix · [Flake](../nix.md)**

```sh
nix run github:PapilotAI/papilot -- demo
```

<sub>關於 flake、profile 與 dev shell 的用法，請參閱 <a href="../nix.md">Nix 指南</a>。</sub>

<picture><source media="(prefers-color-scheme: dark)" srcset="../assets/readme-icons/npm-dark.svg"><img src="../assets/readme-icons/npm.svg" width="16" height="16" align="absmiddle" alt=""></picture>&nbsp;**Node.js CLI · [npm](https://www.npmjs.com/package/papilot)**

```sh
npm install -g papilot
papilot demo
```

<sub>需要 Node.js 22.22+ — 請參閱<a href="../guide.md#install-and-run">安裝指南</a>。</sub>

</details>

<p align="center"><sub>免費且開源。需要 Git、TeX 發行版，以及已登入的<a href="#agents">智慧代理</a>。</sub></p>

<a id="agents"></a>

<a id="works-with-your-agent"></a>

## 與您的智慧代理搭配使用

<p align="center">
  <a href="../guide.md#agents">
    <picture>
      <source media="(prefers-color-scheme: dark) and (max-width: 600px)" srcset="../assets/readme-agents/grid-compact-dark.png">
      <source media="(prefers-color-scheme: dark)" srcset="../assets/readme-agents/grid-dark.png">
      <source media="(max-width: 600px)" srcset="../assets/readme-agents/grid-compact.png">
      <img src="../assets/readme-agents/grid.png" alt="Papilot Writer、Codex、Claude、Cursor、GitHub Copilot、Grok、Antigravity、Kimi、GLM、ZCode、DeepSeek、Qwen、OpenCode、Qoder、CodeBuddy、Hermes、WorkBuddy 與 Pi" width="848">
    </picture>
  </a>
</p>

<p align="center"><sub>直接使用您現有的帳號登入或 API 金鑰，或使用內建的 Papilot Writer。<a href="../guide.md#agents">設定說明</a></sub></p>

<a id="how-it-works"></a>

<a id="how-it-works"></a>

## 運作方式

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark) and (max-width: 600px)" srcset="../assets/readme-showcase/flow-compact-dark.png">
    <source media="(prefers-color-scheme: dark)" srcset="../assets/readme-showcase/flow-dark.png">
    <source media="(max-width: 600px)" srcset="../assets/readme-showcase/flow-compact.png">
    <img src="../assets/readme-showcase/flow.png" alt="1. 開啟您的文件：資料夾、Markdown 檔案、Overleaf 專案或範本。2. 在頁面上標註。3. 智慧代理在獨立的 Git 工作樹中編輯副本。4. 檢視排版結果：該句子轉換為繪製於頁面上的 T-Abs 推論規則。5. 由您決定：接受、拒絕，或留言進行下一輪修改。6. 提交並同步：變更寫入您的檔案與 Git 歷史紀錄，若已連結 Overleaf 亦會同步更新。" width="1000">
  </picture>
</p>

<a id="documentation-and-community"></a>

<a id="community"></a>

## 社群

<p align="center">
<a href="https://github.com/PapilotAI/papilot/issues/new/choose"><picture><source media="(prefers-color-scheme: dark) and (max-width: 600px)" srcset="../assets/readme-community/issue-compact-dark.png"><source media="(prefers-color-scheme: dark)" srcset="../assets/readme-community/issue-dark.png"><source media="(max-width: 600px)" srcset="../assets/readme-community/issue-compact.png"><img src="../assets/readme-community/issue.png" alt="回報錯誤：建立 Issue，即使只有初步描述也沒問題。" width="49%"></picture></a>
<a href="https://github.com/PapilotAI/papilot/discussions"><picture><source media="(prefers-color-scheme: dark) and (max-width: 600px)" srcset="../assets/readme-community/discussion-compact-dark.png"><source media="(prefers-color-scheme: dark)" srcset="../assets/readme-community/discussion-dark.png"><source media="(max-width: 600px)" srcset="../assets/readme-community/discussion-compact.png"><img src="../assets/readme-community/discussion.png" alt="在 Discussions 中提問或分享想法。" width="49%"></picture></a>
<a href="https://discord.gg/WdgZDDAvwj"><picture><source media="(prefers-color-scheme: dark) and (max-width: 600px)" srcset="../assets/readme-community/discord-compact-dark.png"><source media="(prefers-color-scheme: dark)" srcset="../assets/readme-community/discord-dark.png"><source media="(max-width: 600px)" srcset="../assets/readme-community/discord-compact.png"><img src="../assets/readme-community/discord.png" alt="在 Discord 上與開發及使用 Papilot 的夥伴交流。" width="49%"></picture></a>
<a href="../../.github/CONTRIBUTING.md"><picture><source media="(prefers-color-scheme: dark) and (max-width: 600px)" srcset="../assets/readme-community/contribute-compact-dark.png"><source media="(prefers-color-scheme: dark)" srcset="../assets/readme-community/contribute-dark.png"><source media="(max-width: 600px)" srcset="../assets/readme-community/contribute-compact.png"><img src="../assets/readme-community/contribute.png" alt="參與貢獻：歡迎提交 Pull Request，包括由 AI 智慧代理協助撰寫的貢獻。" width="49%"></picture></a>
</p>

Papilot 更新頻繁：請參閱[更新日誌](../../CHANGELOG.md)。

<a id="contributors"></a>

## 貢獻者

<p>
  <a href="https://github.com/PapilotAI/papilot/graphs/contributors">
    <picture>
      <source media="(max-width: 600px)" srcset="https://papilot.ai/readme-contributors/compact.svg">
      <img src="https://papilot.ai/readme-contributors/desktop.svg" alt="Papilot 的貢獻者">
    </picture>
  </a>
</p>

<a id="star-history"></a>

## Star 歷史

如果 Papilot 為您節省了時間，歡迎點選 Star，幫助更多研究人員發現它。

<a href="https://www.star-history.com/?repos=papilotai%2Fpapilot&type=date&legend=bottom-right">
 <picture>
   <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/chart?repos=papilotai/papilot&type=date&theme=dark&legend=bottom-right" />
   <source media="(prefers-color-scheme: light)" srcset="https://api.star-history.com/chart?repos=papilotai/papilot&type=date&legend=bottom-right" />
   <img alt="Star 歷史趨勢圖" src="https://api.star-history.com/chart?repos=papilotai/papilot&type=date&legend=bottom-right" />
 </picture>
</a>

---

<p align="center"><sub><a href="../../LICENSE">MIT</a> © 2026 PapilotAI。感謝 <a href="https://linux.do/">LINUX DO</a> 的朋友們。</sub></p>
