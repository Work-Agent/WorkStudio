/**
 * 系统设置卡片清单。
 *
 * 资源诊断 / URA 绑定已随 URA 退役；设置页只保留仍由新域支撑的卡片。
 */

import { PRODUCT_NAME } from '../../../shared/product.ts';
import type { SettingsPage } from './domains.ts';

export const DEFAULT_SETTINGS_PAGES: SettingsPage[] = [
  {
    id: 'appearance',
    label: '外观与主题',
    desc: '浅色 / 深色 / 跟随系统 · 界面缩放',
    icon: 'palette',
    keywords: '皮肤 亮色 暗色 字体 大小',
  },
  {
    id: 'welcome',
    label: '我的工作',
    desc: '打开工作区 / 新建文件',
    icon: 'sparkles',
    internal: true,
  },
  {
    id: 'preferences',
    label: '偏好设置',
    desc: 'App 默认 / 本工作区两层配置',
    icon: 'sliders',
    keywords:
      '代理 网络 直连 素材检索 思考过程 工具调用 会话展示 网页操作 确认 上传 全部允许',
  },
  {
    id: 'updates',
    label: '关于与更新',
    desc: '版本检查 · 安装包下载',
    icon: 'download',
    keywords: '更新源 GitHub COS 自动更新 手动更新',
  },
  {
    id: 'models',
    label: '模型连接',
    desc: '供应商登录 · 模型目录 · API Key',
    icon: 'cpu',
    keywords: '配置模型 密钥 凭证 Base URL 接口地址',
  },
  {
    id: 'account',
    label: '账号',
    desc: `${PRODUCT_NAME} 登录与账号状态`,
    icon: 'account',
    keywords: 'Simbalink 扫码 登录 退出登录',
  },
  {
    id: 'plugins',
    label: '插件管理',
    internal: true,
    desc: '已安装插件与插件目录 · 安装 / 更新 / 卸载',
    icon: 'package',
    keywords: 'COS GitHub 插件来源 手动安装',
  },
  {
    id: 'extensions',
    label: '助手扩展',
    desc: '社区包安装 · 已加载扩展',
    icon: 'puzzle',
  },
  {
    id: 'skills',
    label: '技能',
    desc: '已加载清单',
    icon: 'book',
  },
  {
    id: 'grants',
    label: '命令授权',
    desc: '助手命令授权 · 单条 / 全部撤销',
    icon: 'shield-check',
    keywords: '权限 确认 授权记录',
  },
  {
    id: 'sessions',
    label: '会话历史',
    desc: '会话列表 · 切换 · Trace · 导出与删除',
    icon: 'messages',
  },
  {
    id: 'workspaces',
    label: '工作区',
    desc: '注册表 · 切换 / 打开目录',
    icon: 'folder',
    keywords: '项目 文件夹 添加 管理 重命名',
  },
  {
    id: 'storage',
    label: '存储与数据',
    desc: '落盘位置 · 会话目录 · 版本信息',
    icon: 'hard-drive',
  },
];
