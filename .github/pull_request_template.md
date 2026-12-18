## 变更

<!-- 这个 PR 做了什么，为什么需要它 -->

## 类型

- [ ] 修复
- [ ] 新功能
- [ ] 重构 / 性能
- [ ] 文档 / 构建 / CI

## 验证

- [ ] `pnpm verify` 通过
- [ ] UI 改动已重启 dev 并实际操作（附截图或录屏）
- [ ] 改动 `web/`、`server/`、协议或桌面壳时，已在干净提交上跑 `pnpm perf:gate`（或说明为何无需性能门禁）
- [ ] 涉及协议、写路径、会话解析、鉴权或跨模块改动时，已在描述里说明影响面与回滚方式

## 提交信息

- [ ] PR 标题符合 `type(scope): 描述`（squash 后它会成为 `main` 上的提交信息）
- [ ] 涉及文案时已运行 `pnpm -C web exec lingui extract --clean` 并提交 `web/src/locales/*.po`

## 文档

- [ ] 受影响的 `docs/` 已同步更新（不需要则勾选）

## 关联

Closes #
