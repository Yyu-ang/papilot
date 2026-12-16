<div align="center">

<img src="../assets/wordmark.svg#gh-light-mode-only" width="220" height="69" alt="Papilot"><img src="../assets/wordmark-dark.svg#gh-dark-mode-only" width="220" height="69" alt="Papilot"><br>**차세대 AI LaTeX 편집기**

<h3><code>.tex</code>를&nbsp;직접&nbsp;읽고&nbsp;쓰지&nbsp;마세요&emsp;<img src="../assets/pdf.svg" width="17" height="24" align="absmiddle" alt="PDF">에서&nbsp;바로&nbsp;작업하세요</h3>

<a href="https://papilot.ai"><b>papilot.ai</b></a>&emsp;<a href="https://papilot.ai/demo">온라인 데모</a>&emsp;<a href="#get-started">시작하기</a>&emsp;<a href="#agents">에이전트</a>&emsp;<a href="#how-it-works">작동 방식</a>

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
  <img src="../assets/readme-showcase/hero.png" alt="Papilot이 AI 편집 내용을 PDF 위에 조판된 변경 전후 비교와 함께 수락, 거절, 의견 버튼으로 보여줍니다." width="900">
</picture>
</a>
</p>

<a id="features"></a>

<a id="why-papilot"></a>

## 왜 Papilot인가

<table>
<tr>
<td width="50%" valign="top">
<picture><source media="(prefers-color-scheme: dark)" srcset="../assets/readme-showcase/why-annotate-dark.png"><img src="../assets/readme-showcase/why-annotate.png" alt="PDF에서 영역으로 지정된 문장과 그림에 각각 에이전트를 위한 주석이 달려 있습니다." width="100%"></picture><br>
<b>페이지 위에서 바로 지정</b><br>
문장을 선택하거나 수식 또는 그림에 박스를 치고 수정할 내용을 적어 보세요. 어느 파일에 있든 에이전트에 정확한 소스 줄이 전달됩니다.
</td>
<td width="50%" valign="top">
<picture><source media="(prefers-color-scheme: dark)" srcset="../assets/readme-showcase/why-review-dark.png"><img src="../assets/readme-showcase/why-review.png" alt="조판된 변경 전후 비교와 수락, 거절, 의견 버튼." width="100%"></picture><br>
<b>조판된 상태로 모든 변경 사항 검토</b><br>
모든 편집 결과는 PDF나 렌더링된 페이지 위에 변경 전후 비교로 표시됩니다. 수락, 거절하거나 의견을 남기세요. 수락하기 전까지는 문서에 아무것도 반영되지 않습니다.
</td>
</tr>
<tr>
<td width="50%" valign="top">
<picture><source media="(prefers-color-scheme: dark)" srcset="../assets/readme-showcase/why-overleaf-dark.png"><img src="../assets/readme-showcase/why-overleaf.png" alt="나란히 놓인 Papilot과 Overleaf가 양방향으로 실시간 동기화되며, Overleaf에 공동 저자의 커서가 표시됩니다." width="100%"></picture><br>
<b><picture><source media="(prefers-color-scheme: dark)" srcset="../assets/readme-icons/overleaf-dark.svg"><img src="../assets/readme-icons/overleaf.svg" width="16" height="16" align="absmiddle" alt=""></picture>&nbsp;Overleaf 실시간 동기화</b><br>
공동 저자는 그대로 Overleaf에서 계속 집필할 수 있습니다. 내가 수락한 변경 사항은 약 1초 만에 전달되고, 공동 저자의 변경 사항도 이름과 함께 내 파일과 PDF에 반영됩니다.
</td>
<td width="50%" valign="top">
<picture><source media="(prefers-color-scheme: dark)" srcset="../assets/readme-showcase/why-agents-dark.png"><img src="../assets/readme-showcase/why-agents.png" alt="채팅창 아래의 모델 메뉴에 Codex, Claude, GLM 모델이 표시됩니다." width="100%"></picture><br>
<b>어떤 에이전트든, 어떤 모델이든</b><br>
채팅창 아래에서 연결된 모든 에이전트의 모델을 선택할 수 있습니다. 다른 에이전트로 전환하면 Papilot이 해당 에이전트로 요청을 다시 실행합니다.
</td>
</tr>
<tr>
<td width="50%" valign="top">
<picture><source media="(prefers-color-scheme: dark)" srcset="../assets/readme-showcase/why-record-dark.png"><img src="../assets/readme-showcase/why-record.png" alt="수락된 변경 사항이 메시지와 함께 커밋 및 푸시되어 버전 기록에 표시됩니다." width="100%"></picture><br>
<b>모든 변경 사항을 기록으로 보존</b><br>
각 작업은 원본 파일과 분리된 별도의 Git 작업 트리에서 실행됩니다. 수락한 변경 사항을 커밋하는 단계가 분리되어 있으며, 모든 변경 내역은 Git 기록에 남습니다.
</td>
<td width="50%" valign="top">
<picture><source media="(prefers-color-scheme: dark)" srcset="../assets/readme-showcase/why-phone-dark.png"><img src="../assets/readme-showcase/why-phone.png" alt="데스크톱 창 앞의 스마트폰 화면에 동일한 검토 화면이 표시됩니다." width="100%"></picture><br>
<b>스마트폰에서도 검토</b><br>
<a href="../guide.md#remote-access-with-tailscale">Tailscale</a>을 통해 스마트폰이나 태블릿에서 Papilot을 열고, 책상 밖에서도 PDF를 읽고 표시하며 변경 사항을 수락할 수 있습니다.
</td>
</tr>
<tr>
<td colspan="2" valign="top">
<picture><source media="(prefers-color-scheme: dark)" srcset="../assets/readme-showcase/why-universe-dark.png"><img src="../assets/readme-showcase/why-universe.png" alt="Papilot Universe: 학위논문, 학술지, 학술대회, 이력서(CV), 포스터용 LaTeX 템플릿." width="100%"></picture><br>
<b>템플릿으로 바로 시작</b><br>
<a href="https://papilot.ai/universe/">Papilot Universe</a>와 <a href="https://typst.app/universe">Typst Universe</a>는 학위논문, 학술지 및 학술대회 양식, 슬라이드, 포스터, 이력서(CV), 단행본을 아우르며, 400개 이상의 학술대회에 대해 논문 모집 요강에서 요구하는 템플릿을 연결해 줍니다. 하나를 선택하면 Papilot이 바로 컴파일할 수 있는 문서를 생성합니다.
</td>
</tr>
</table>

<a id="quick-start"></a>
<a id="get-started"></a>
<a id="downloads"></a>

<a id="get-started"></a>

## 시작하기

<p align="center">
<a href="https://papilot.ai/#download"><picture><source media="(prefers-color-scheme: dark) and (max-width: 600px)" srcset="../assets/readme-downloads/mac-compact-dark.png"><source media="(prefers-color-scheme: dark)" srcset="../assets/readme-downloads/mac-dark.png"><source media="(max-width: 600px)" srcset="../assets/readme-downloads/mac-compact.png"><img src="../assets/readme-downloads/mac.png" alt="macOS용 다운로드: Apple silicon 및 Intel, DMG, ZIP 또는 Homebrew." width="49%"></picture></a>
<a href="https://papilot.ai/#download"><picture><source media="(prefers-color-scheme: dark) and (max-width: 600px)" srcset="../assets/readme-downloads/windows-compact-dark.png"><source media="(prefers-color-scheme: dark)" srcset="../assets/readme-downloads/windows-dark.png"><source media="(max-width: 600px)" srcset="../assets/readme-downloads/windows-compact.png"><img src="../assets/readme-downloads/windows.png" alt="Windows용 다운로드: x64 설치 프로그램, 포터블 앱 또는 Scoop." width="49%"></picture></a>
<a href="https://papilot.ai/#download"><picture><source media="(prefers-color-scheme: dark) and (max-width: 600px)" srcset="../assets/readme-downloads/linux-compact-dark.png"><source media="(prefers-color-scheme: dark)" srcset="../assets/readme-downloads/linux-dark.png"><source media="(max-width: 600px)" srcset="../assets/readme-downloads/linux-compact.png"><img src="../assets/readme-downloads/linux.png" alt="Linux용 다운로드: AppImage, APT (.deb), AUR 또는 Nix." width="49%"></picture></a>
<a href="../guide.md#install-and-run"><picture><source media="(prefers-color-scheme: dark) and (max-width: 600px)" srcset="../assets/readme-downloads/terminal-compact-dark.png"><source media="(prefers-color-scheme: dark)" srcset="../assets/readme-downloads/terminal-dark.png"><source media="(max-width: 600px)" srcset="../assets/readme-downloads/terminal-compact.png"><img src="../assets/readme-downloads/terminal.png" alt="터미널에서 설치: npm install -g papilot 실행 후 papilot demo. Node.js 22.22+ 필요." width="49%"></picture></a>
</p>

<details>
<summary><picture><source media="(prefers-color-scheme: dark) and (max-width: 600px)" srcset="../assets/readme-downloads/pm-bar-compact-dark.png"><source media="(prefers-color-scheme: dark)" srcset="../assets/readme-downloads/pm-bar-dark.png"><source media="(max-width: 600px)" srcset="../assets/readme-downloads/pm-bar-compact.png"><img src="../assets/readme-downloads/pm-bar.png" alt="패키지 관리자: Homebrew, Scoop, APT, AUR, Nix 및 npm — 설치 명령어 보기" width="96%" align="absmiddle"></picture></summary>

<br>

<picture><source media="(prefers-color-scheme: dark)" srcset="../assets/readme-icons/homebrew-dark.svg"><img src="../assets/readme-icons/homebrew.svg" width="16" height="16" align="absmiddle" alt=""></picture>&nbsp;**macOS · [Homebrew](https://github.com/PapilotAI/homebrew-tap)**

```sh
brew tap PapilotAI/tap
brew trust PapilotAI/tap
brew install --cask PapilotAI/tap/papilot
```

<sub>미서명 앱 — 첫 실행 시 개인정보 보호 및 보안에서 허용해 주세요(<a href="https://github.com/PapilotAI/homebrew-tap#gatekeeper-note">자세히 보기</a>).</sub>

<picture><source media="(prefers-color-scheme: dark)" srcset="../assets/readme-icons/scoop-dark.svg"><img src="../assets/readme-icons/scoop.svg" width="16" height="16" align="absmiddle" alt=""></picture>&nbsp;**Windows · [Scoop](https://github.com/PapilotAI/scoop-bucket)**

```powershell
scoop bucket add papilot https://github.com/PapilotAI/scoop-bucket
scoop install papilot/papilot
```

<sub>언제든 <code>scoop update papilot</code>으로 업그레이드할 수 있습니다.</sub>

<picture><source media="(prefers-color-scheme: dark)" srcset="../assets/readme-icons/debian-dark.svg"><img src="../assets/readme-icons/debian.svg" width="15" height="15" align="absmiddle" alt=""></picture>&nbsp;<picture><source media="(prefers-color-scheme: dark)" srcset="../assets/readme-icons/ubuntu-dark.svg"><img src="../assets/readme-icons/ubuntu.svg" width="15" height="15" align="absmiddle" alt=""></picture>&nbsp;**Debian / Ubuntu · [APT](../apt.md)**

```sh
curl -fsSL https://papilot.ai/apt/gpg.key | sudo gpg --dearmor -o /etc/apt/keyrings/papilot.gpg
echo "deb [arch=amd64 signed-by=/etc/apt/keyrings/papilot.gpg] https://papilot.ai/apt stable main" |
  sudo tee /etc/apt/sources.list.d/papilot.list
sudo apt update && sudo apt install papilot
```

<sub>서명된 저장소 — <a href="../apt.md">APT 가이드</a>에서 지문(fingerprint)을 확인하세요.</sub>

<picture><source media="(prefers-color-scheme: dark)" srcset="../assets/readme-icons/archlinux-dark.svg"><img src="../assets/readme-icons/archlinux.svg" width="15" height="15" align="absmiddle" alt=""></picture>&nbsp;**Arch Linux · [AUR](../aur.md)**

```sh
paru -S papilot-bin
```

<sub>또는 <code>makepkg -si</code>로 직접 빌드할 수 있습니다 — <a href="../aur.md">Arch 가이드</a>를 참고하세요.</sub>

<picture><source media="(prefers-color-scheme: dark)" srcset="../assets/readme-icons/nixos-dark.svg"><img src="../assets/readme-icons/nixos.svg" width="15" height="15" align="absmiddle" alt=""></picture>&nbsp;**Nix · [Flake](../nix.md)**

```sh
nix run github:PapilotAI/papilot -- demo
```

<sub>Flake, 프로필, 개발 셸에 대한 자세한 내용은 <a href="../nix.md">Nix 가이드</a>를 참고하세요.</sub>

<picture><source media="(prefers-color-scheme: dark)" srcset="../assets/readme-icons/npm-dark.svg"><img src="../assets/readme-icons/npm.svg" width="16" height="16" align="absmiddle" alt=""></picture>&nbsp;**Node.js CLI · [npm](https://www.npmjs.com/package/papilot)**

```sh
npm install -g papilot
papilot demo
```

<sub>Node.js 22.22+ 필요 — <a href="../guide.md#install-and-run">설치 가이드</a>를 참고하세요.</sub>

</details>

<p align="center"><sub>무료 오픈 소스입니다. Git, TeX 배포판, 그리고 로그인된 <a href="#agents">에이전트</a>가 필요합니다.</sub></p>

<a id="agents"></a>

<a id="works-with-your-agent"></a>

## 사용 중인 에이전트와 연동

<p align="center">
  <a href="../guide.md#agents">
    <picture>
      <source media="(prefers-color-scheme: dark) and (max-width: 600px)" srcset="../assets/readme-agents/grid-compact-dark.png">
      <source media="(prefers-color-scheme: dark)" srcset="../assets/readme-agents/grid-dark.png">
      <source media="(max-width: 600px)" srcset="../assets/readme-agents/grid-compact.png">
      <img src="../assets/readme-agents/grid.png" alt="Papilot Writer, Codex, Claude, Cursor, GitHub Copilot, Grok, Antigravity, Kimi, GLM, ZCode, DeepSeek, Qwen, OpenCode, Qoder, CodeBuddy, Hermes, WorkBuddy 및 Pi" width="848">
    </picture>
  </a>
</p>

<p align="center"><sub>기존 로그인 계정이나 API 키를 그대로 사용하거나, 내장된 Papilot Writer를 사용하세요. <a href="../guide.md#agents">설정 방법</a></sub></p>

<a id="how-it-works"></a>

<a id="how-it-works"></a>

## 작동 방식

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark) and (max-width: 600px)" srcset="../assets/readme-showcase/flow-compact-dark.png">
    <source media="(prefers-color-scheme: dark)" srcset="../assets/readme-showcase/flow-dark.png">
    <source media="(max-width: 600px)" srcset="../assets/readme-showcase/flow-compact.png">
    <img src="../assets/readme-showcase/flow.png" alt="1. 문서 열기: 폴더, Markdown 파일, Overleaf 프로젝트 또는 템플릿을 엽니다. 2. 페이지에 표시하기. 3. 에이전트가 별도의 Git 작업 트리에 있는 복사본을 편집합니다. 4. 조판 결과 확인: 문장이 T-Abs 추론 규칙으로 변환되어 페이지에 그려집니다. 5. 직접 결정: 수락 또는 거절하거나, 의견을 남겨 추가 수정을 요청합니다. 6. 커밋 및 동기화: 변경 사항이 파일과 Git 기록에 반영되며, 연동된 경우 Overleaf와 동기화됩니다." width="1000">
  </picture>
</p>

<a id="documentation-and-community"></a>

<a id="community"></a>

## 커뮤니티

<p align="center">
<a href="https://github.com/PapilotAI/papilot/issues/new/choose"><picture><source media="(prefers-color-scheme: dark) and (max-width: 600px)" srcset="../assets/readme-community/issue-compact-dark.png"><source media="(prefers-color-scheme: dark)" srcset="../assets/readme-community/issue-dark.png"><source media="(max-width: 600px)" srcset="../assets/readme-community/issue-compact.png"><img src="../assets/readme-community/issue.png" alt="버그 제보: 간단한 내용이라도 이슈로 등록해 주세요." width="49%"></picture></a>
<a href="https://github.com/PapilotAI/papilot/discussions"><picture><source media="(prefers-color-scheme: dark) and (max-width: 600px)" srcset="../assets/readme-community/discussion-compact-dark.png"><source media="(prefers-color-scheme: dark)" srcset="../assets/readme-community/discussion-dark.png"><source media="(max-width: 600px)" srcset="../assets/readme-community/discussion-compact.png"><img src="../assets/readme-community/discussion.png" alt="Discussions에서 질문하거나 아이디어를 공유하세요." width="49%"></picture></a>
<a href="https://discord.gg/WdgZDDAvwj"><picture><source media="(prefers-color-scheme: dark) and (max-width: 600px)" srcset="../assets/readme-community/discord-compact-dark.png"><source media="(prefers-color-scheme: dark)" srcset="../assets/readme-community/discord-dark.png"><source media="(max-width: 600px)" srcset="../assets/readme-community/discord-compact.png"><img src="../assets/readme-community/discord.png" alt="Discord에서 Papilot 개발진 및 사용자들과 대화하세요." width="49%"></picture></a>
<a href="../../.github/CONTRIBUTING.md"><picture><source media="(prefers-color-scheme: dark) and (max-width: 600px)" srcset="../assets/readme-community/contribute-compact-dark.png"><source media="(prefers-color-scheme: dark)" srcset="../assets/readme-community/contribute-dark.png"><source media="(max-width: 600px)" srcset="../assets/readme-community/contribute-compact.png"><img src="../assets/readme-community/contribute.png" alt="기여하기: AI 에이전트로 작성한 것을 포함해 모든 풀 리퀘스트를 환영합니다." width="49%"></picture></a>
</p>

Papilot은 자주 업데이트됩니다. [변경 로그](../../CHANGELOG.md)를 확인하세요.

<a id="contributors"></a>

## 기여자

<p>
  <a href="https://github.com/PapilotAI/papilot/graphs/contributors">
    <picture>
      <source media="(max-width: 600px)" srcset="https://papilot.ai/readme-contributors/compact.svg">
      <img src="https://papilot.ai/readme-contributors/desktop.svg" alt="Papilot 기여자">
    </picture>
  </a>
</p>

<a id="star-history"></a>

## 스타 추이

Papilot으로 시간을 절약하셨다면, 다른 연구자들도 발견할 수 있도록 스타를 남겨 주세요.

<a href="https://www.star-history.com/?repos=papilotai%2Fpapilot&type=date&legend=bottom-right">
 <picture>
   <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/chart?repos=papilotai/papilot&type=date&theme=dark&legend=bottom-right" />
   <source media="(prefers-color-scheme: light)" srcset="https://api.star-history.com/chart?repos=papilotai/papilot&type=date&legend=bottom-right" />
   <img alt="스타 추이 차트" src="https://api.star-history.com/chart?repos=papilotai/papilot&type=date&legend=bottom-right" />
 </picture>
</a>

---

<p align="center"><sub><a href="../../LICENSE">MIT</a> © 2026 PapilotAI. <a href="https://linux.do/">LINUX DO</a>의 친구들에게 감사를 전합니다.</sub></p>
