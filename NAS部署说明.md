# 数据分析管控台 — 群晖 NAS 部署说明

适用于群晖 DSM 7.2+（Container Manager）。自选名单在 `server/src/watchlist.ts`，按需改成你自己的。

## 部署步骤（DSM 7.2+，Container Manager）

1. 套件中心安装 **Container Manager**（旧版 DSM 叫 Docker）。
2. File Station 打开 `docker` 共享文件夹，上传本压缩包并解压，得到 `data-analysis-console-nas` 文件夹（里面直接是 Dockerfile、docker-compose.yml 等文件，不要多套一层）。
3. （可选）编辑文件夹里的 `.env`，填 FRED / BEA 的 key；不填也能跑，对应卡片显示“密钥未配置”。
4. Container Manager → **项目** → 新增 → 项目名称填 `data-analysis-console`，路径选上一步的文件夹 → 它会自动识别 `docker-compose.yml` → 下一步，构建并启动。首次构建要拉 oven/bun 镜像并装依赖，几分钟。
5. 浏览器打开 `http://群晖的IP:3000`。首次启动数据库为空，后台会自动拉一轮数据回填，等几分钟再刷新页面；之后每小时自动刷新一次。

## 常见坑

- **拉镜像慢/失败**：Docker Hub 国内经常连不上。Container Manager → 注册表 → 设置，可加镜像加速地址；或让群晖走你自己的代理拉取。
- **3000 端口被占**：改 `docker-compose.yml` 里 `"${PORT:-3000}:3000"` 左边的 3000 为空闲端口（如 8080），访问改用该端口。
- **ARM 机型**（如 DS220j 等低端款）：内存小，构建可能很慢或失败。先报型号，可改走预构建镜像导入。
- **数据备份**：数据在项目文件夹的 `data/app.db`，备份拷这个文件；删容器不丢数据。
- **外网访问**：只在内网用最简单；不要把 3000 直接端口转发暴露公网。确需外网访问时，先在 `.env` 设置 `SITE_AUTH_HASH`（站点登录门）与 `ADMIN_TOKEN`，再走隧道/VPN。
