# Martin Luk 风险与仓位终端

基于 Cloudflare Pages 与 Pages Functions 的动量交易风控与仓位计算终端。

- **前端资源**：`public/index.html`、`public/app.js`、`public/styles.css`（由 Tailwind CSS v4 预编译压缩，移除运行时 CDN，零首屏渲染阻塞），支持本地偏好持久化、防并发竞态拉取、加密货币小数仓位与标准 SMA 种子 EMA 计算。
- **行情网关**：同源 `/api/quote`（`functions/api/quote.js`）支持 Cloudflare 边缘缓存（`caches.default`），依次尝试 Yahoo query2、腾讯财经（并发探测美股后缀）、Nasdaq（并发探测 stocks/etf）与 Stooq（按日期区间裁剪 CSV），并转换为统一的 Yahoo Chart 结构。日线备用源可能延迟，页面会显示实际来源；所有来源失败时提示失败，不填入模拟价格。
- **安全与缓存策略**：通过 `public/_headers` 配置安全响应头与静态资源缓存策略，并通过 `wrangler.jsonc` 固定 `compatibility_date` 与输出目录。

## 本地开发与测试

安装 Node.js 后运行：

```bash
npm install
npm run build:css   # 编译压缩 public/styles.css
npm test            # 运行行情网关与风控计算单元测试
npm run dev         # 启动 Wrangler Pages 本地预览
```

直接双击 `public/index.html` 时没有同源 Function，页面仍会回退至公共代理。

## 发布

项目已发布到 [Cloudflare Pages](https://martin-luk-calculator.pages.dev/)，源代码位于 [GitHub](https://github.com/glows/martin-luk-risk-calculator)。后续更新时：

- Windows PowerShell：`./deploy.ps1`（可选传入提交信息 `./deploy.ps1 "Optimize quote API"`）
- macOS / Linux：`bash deploy.sh`（可选传入提交信息 `bash deploy.sh "Optimize quote API"`）

脚本会先编译样式、运行测试、提交并推送更改，再部署到现有 Cloudflare Pages 项目。运行前确保 GitHub 和 Wrangler 命令行已登录。

若希望以后每次推送自动部署，请在 Cloudflare Dashboard 的 Workers & Pages 中创建**新的 Git 集成 Pages 项目**并连接 GitHub 仓库，输出目录设为 `public`，构建命令留空（`public/styles.css` 已随仓库提交）。
