
```
编写nodejs代码index.js和package.json，

fetch 流式下载 https://github.com/SagerNet/sing-box/releases/download/v1.14.8/sing-box-1.14.8-linux-amd64-musl.tar.gz,

部署在nodejs主机上，只考虑linux系统amd64和arm64。

部署hysteria2或tuic节点，端口默认都是0，HY2_PORT填写了端口就启用hysteria2节点，TUIC_PORT填写了端口就启用tuic节点，两个都填写的话不能同一个端口，共用密码(用户填写或随机生成)，uuid随机生成，sni为www.bing.com

selfsigned 库自签证书，计算证书sha-256，节点带上SHA-256，适配v2rayN

index.js同目录下创建.npm文件夹，二进制、节点链接等文件统一放进去，

增加部署anytls节点，端口号可以与hysteria2/tuic共存，密码和hysteria2共用，证书和hysteria2共用

增加部署vless+ws搭配cloudflared隧道节点，uuid和tuicUUID共用，ARGO_TOKEN有填写就固定隧道节点，没有就临时隧道节点，ARGO_DOMAIN可填可不填，ARGO_PORT默认8080，ARGO_PROTOCAL默认http2，WS_PATH随机生成

密码、uuid、WS_PATH存到.npm/state.json里面，重启可复用

以sing-box官方最新文档https://sing-box.sagernet.org/为主，编写代码配置

SHOW_LOG为true，显示sing-box、argo日志，否则隐藏sing-box、argo日志

简洁代码
```
