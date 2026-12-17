export interface LicenseNotice {
  name: string;
  version: string;
  license: string;
  url: string;
  notices: { name: string; text: string }[];
}

export interface AppInfo {
  version: string;
  /** Short build identifier (git commit) so a phone can confirm it runs the latest frontend. */
  build?: string;
  repository: string;
  issues: string;
  license: string;
  licenseText: string;
}
