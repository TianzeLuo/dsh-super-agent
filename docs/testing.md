# 测试

```sh
npm run check:core
npm run test:core
```

- 语法检查和离线回归均不调用模型。依赖本机证据的用例会在证据缺失时跳过。各版本的结果见[兼容记录](compat-matrix.md)。
- `test/client-bundle.mjs` 用最小 DOM/React 桩加载 `lib/client.js`，暴露 `__internals`，
  因此面板逻辑（落点、retain、预览、徽标、导航守卫）可在 Node 里直接断言。
- 测试文件按模块拆分：`plugin.test.mjs`（宿主生命周期）、`activity.test.mjs`（活动排序/游标分页）、`activity-ui.test.mjs`（活动分页/收起状态机）、`approval.test.mjs`（审批阻塞/策略预留）、`attachment-refs.test.mjs`（会话附件引用 `msg:` 解析/限额/错误）、`independence.test.mjs`
  （不跨包 import / 可选 service）、`notification-nav.test.mjs`（通知落点/retain）、`client-*.test.mjs`（面板）、`instances`/`objectives`/`schedules`/
  `attendance`/`agreements` 等纯逻辑。
- 逐文件映射与契约说明见 [design.md](design.md) 的「测试」一节。
- 记忆 Worker 的真实模型验证见[场景验证](memory-evaluation.md)，隔离 profile 和浏览器冒烟验证见[兼容记录](compat-matrix.md)。
