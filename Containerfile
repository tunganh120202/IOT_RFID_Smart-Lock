# Image Node-RED cho demo: nodered/node-red gốc KHÔNG kèm node `e-mail`
# (node-red-node-email), nên phải build image này trước khi chạy container.
# Pin phiên bản để dựng lại ở máy khác cho ra cùng kết quả.
FROM docker.io/nodered/node-red:latest
RUN npm install --no-audit --no-fund --omit=dev node-red-node-email@5.2.5
