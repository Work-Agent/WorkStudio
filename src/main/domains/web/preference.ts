/**
 * 站点偏好：把 `allowedDomains` 变成"排序权重"，不是硬过滤。
 *
 * 白名单过期或主题特殊时，硬过滤会让结果归零；排序则永远有候选可用，
 * 而权威来源优先。`www.news.cn` 与 `news.cn` 视为同一个站。
 */

export function isPreferredDomain(
  domain: string,
  allowed: readonly string[],
): boolean {
  if (!domain) return false;
  const host = domain.replace(/^www\./i, '').toLowerCase();
  return allowed.some((entry) => {
    const target = entry.replace(/^www\./i, '').toLowerCase();
    if (!target) return false;
    return host === target || host.endsWith(`.${target}`);
  });
}

/** 稳定排序：命中白名单的在前，其余保持原序。 */
export function rankByPreference<
  T extends { domain: string; preferred?: boolean },
>(items: readonly T[], allowed: readonly string[]): T[] {
  if (allowed.length === 0) return [...items];
  const marked = items.map((item) => ({
    ...item,
    preferred: isPreferredDomain(item.domain, allowed),
  }));
  return [
    ...marked.filter((item) => item.preferred),
    ...marked.filter((item) => !item.preferred),
  ];
}
