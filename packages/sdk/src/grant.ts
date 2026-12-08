/**
 * 命令授权范围：一次、本工作区本次运行、始终。
 *
 * 声明在 `PluginCommandExposure.maxGrant`，表示该命令允许的授权上限；
 * 具体授予由用户在授权卡上选择，模型无法自行创建。
 */
export type GrantScope = 'once' | 'session' | 'always';
