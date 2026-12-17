/**
 * 网页标签使用的标准 Chrome User-Agent。
 *
 * Electron 默认 UA 会带上应用名 / Electron 版本，很多站点会据此降级或拦截；
 * 网页视图既然运行的是真实 Chromium，就统一按当前 Chromium 主版本伪装成
 * 对应平台的桌面 Chrome，不暴露 Electron 宿主身份。
 */
export function chromeUserAgent(): string {
  const major = (process.versions.chrome ?? '').split('.')[0] || '120';
  const platform =
    process.platform === 'darwin'
      ? 'Macintosh; Intel Mac OS X 10_15_7'
      : process.platform === 'win32'
        ? 'Windows NT 10.0; Win64; x64'
        : 'X11; Linux x86_64';
  return `Mozilla/5.0 (${platform}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36`;
}
