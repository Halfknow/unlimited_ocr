# 网页与代理服务（Node，端口 9009）
#
# server.js 只用 Node 内置模块，没有 package.json、无需 npm install。
# 职责：托管 web/ 静态页、把 /api/* 转发给 file_parse 与 MinerU、读写解析快照。
FROM node:22-alpine

WORKDIR /app

COPY server.js ./
COPY web ./web

# 快照与源文件目录由 compose 挂卷进来；先建好，避免容器以只读卷启动时 mkdir 失败
RUN mkdir -p snapshots tests test_files

EXPOSE 9009

CMD ["node", "server.js"]
