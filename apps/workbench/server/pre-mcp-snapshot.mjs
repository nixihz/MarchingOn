// 存储层已迁移为 MySQL，升级前快照由数据库层统一备份（例如 mysqldump），不再生成 SQLite 文件副本。
async function noopSnapshot() {}

export const snapshotBeforeAccessUpgrade = noopSnapshot;
export const snapshotBeforeWorkspacesUpgrade = noopSnapshot;
export const snapshotBeforeTaskLinks = noopSnapshot;
export const snapshotBeforeTeamsUpgrade = noopSnapshot;
export const snapshotBeforeMcpUpgrade = noopSnapshot;
export const snapshotBeforeProjectImportsUpgrade = noopSnapshot;
export const snapshotBeforeWorkUpgrade = noopSnapshot;
export const snapshotBeforeBranchesUpgrade = noopSnapshot;
export const snapshotBeforeTaskNumbers = noopSnapshot;
