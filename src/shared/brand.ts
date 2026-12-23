/** docs/ARCHITECTURE.md says what else a new name takes. */
export const APP_NAME = 'Outlookout';
export const APP_ID = 'app.outlookout.mail';
/** Where the source is, and where releases are made. GitHub's number stays the same whatever the repository is called. */
export const REPOSITORY = 'ClermontDigital/outlookout', REPOSITORY_ID = '1508174528';
/** Instructions people are sent to, or send on. */
export const DOCS_URL = `https://github.com/${REPOSITORY}/blob/HEAD/docs/`;
export const DOWNLOAD_URL = `https://github.com/${REPOSITORY}/releases/latest`, newsUrl = (version: string) => `https://github.com/${REPOSITORY}/releases/tag/v${version}`;
