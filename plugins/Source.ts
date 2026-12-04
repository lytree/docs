/**
 * fumadocsSource — content pipeline for the Vue port.
 *
 * Mirrors fumadocs-mdx behaviour:
 *  - scans `content/docs` for .md/.mdx files and `meta.json` page trees
 *  - i18n: locale sub-dirs (content/docs/<locale>/) get a slug prefix (/docs/<locale>/...),
 *    default locale content stays at the root, untouched
 *  - exposes everything through a virtual module `virtual:source`
 *  - extracts frontmatter + table of contents at build time
 *  - generates a client-side full-text search index (per locale)
 *  - emits llms.txt / sitemap.xml / robots.txt / routes.json (dev middleware + build assets)
 *  - generates a 1200x630 OG image per page (SVG -> PNG via @resvg/resvg-js)
 */
import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import matter from 'gray-matter'
import GithubSlugger from 'github-slugger'
import remarkParse from 'remark-parse'
import remarkGfm from 'remark-gfm'
import remarkMath from 'remark-math'
import remarkFrontmatter from 'remark-frontmatter'
import { unified } from 'unified'
import { visit } from 'unist-util-visit'
import { toString as mdastToString } from 'mdast-util-to-string'
import type { Root, Heading, PhrasingContent } from 'mdast'
import type { Plugin, ViteDevServer, ResolvedConfig } from 'vite'
import { generateApiPages, type ApiPage, type ApiDocData, type DocgenOptions } from './Docgen.ts'
import type {
  BannerConfig,
  ConfigHooks,
  DesignTokens,
  FooterConfig,
  HeadConfig,
  NavItem,
  OutlineConfig,
  SidebarConfig,
  UiText,
} from '../src/lib/ConfigTypes.ts'

export const VIRTUAL_SOURCE = 'virtual:source'
const RESOLVED_SOURCE = '\0' + VIRTUAL_SOURCE

const CONTENT_ROOT = 'content/docs'

// ---------------------------------------------------------------------------
// public types
// ---------------------------------------------------------------------------

export interface TocItem {
  title: string
  url: string
  depth: number
}

export interface PageData {
  slug: string // url slug under /docs, locale-prefixed for non-default locales
  locale: string
  file: string // root-relative posix path, e.g. /content/docs/other/js/1.md
  title: string
  description?: string
  toc: TocItem[]
  icon?: string // frontmatter icon (emoji / text glyph)
  full?: boolean // frontmatter full: true — wide page, sidebar + toc hidden
  lastModified?: number // git last commit timestamp (ms)
  api?: ApiDocData // generated API reference payload (docgen pages)
  /** full frontmatter — 布局插槽与页面覆盖都从这里读 */
  frontmatter?: Record<string, unknown>
  /** frontmatter aside: false | 'left' | 'right' */
  aside?: 'left' | 'right' | false
  /** frontmatter outline: false | [min, max] */
  outline?: false | [number, number]
  /** frontmatter pageClass — 追加到 <article> 的类名 */
  pageClass?: string
  /** frontmatter layout — 强制布局变体 */
  layout?: string
  /** frontmatter head — 追加的 head 标签 */
  head?: unknown[]
}

export interface PageTreeNode {
  type: 'page' | 'folder' | 'separator'
  name: string
  url?: string
  title?: string
  description?: string
  icon?: string
  root?: boolean
  defaultOpen?: boolean
  children?: PageTreeNode[]
  index?: string // slug of folder index page
}

export interface SearchEntry {
  id: string
  type: 'page' | 'heading' | 'text'
  url: string
  title: string
  heading?: string
  content?: string
  locale: string
}

export interface SourceData {
  pages: PageData[]
  tree: PageTreeNode[]
  searchIndex: SearchEntry[]
}

export interface LocaleInfo {
  code: string
  name: string
  isDefault: boolean
}

export interface SiteInfo {
  url: string
  title: string
  description: string
  editLink?: { repo: string; branch?: string } // github repo, e.g. user/repo
  /** site-wide announcement banner */
  banner?: {
    id: string // localStorage key suffix — change to re-show
    text: string
    variant?: 'normal' | 'rainbow'
    link?: string
  }
  /** site <head> tags */
  head?: HeadConfig[]
  /** site language */
  lang?: string
  /** site base path */
  base?: string
}

/** 浏览器侧的站点配置（virtual:source 里的 config 区块） */
export interface ClientConfig {
  nav: NavItem[]
  sidebar?: SidebarConfig
  outline: OutlineConfig
  ui: Required<UiText>
  footer?: FooterConfig
  tokens?: DesignTokens
  markdown: { lineNumbers: boolean; containers: Record<string, string> }
}

export interface SourceRoot {
  site: SiteInfo
  /** 站点 UI 配置（导航/侧栏/token/文案） */
  config: ClientConfig
  locales: LocaleInfo[]
  defaultLocale: string
  byLocale: Record<string, SourceData>
  /** every page across locales */
  pages: PageData[]
}

export interface FumadocsSourceOptions {
  site?: {
    url?: string
    title?: string
    description?: string
    lang?: string
    base?: string
    head?: HeadConfig[]
    banner?: BannerConfig
  }
  i18n?: {
    locales: { code: string; name: string }[]
    defaultLocale?: string
  }
  /** generate OG images (default true) */
  og?: boolean
  /** "edit this page" link target */
  editLink?: { repo: string; branch?: string }
  /** TypeDoc powered API reference generation */
  docgen?: DocgenOptions

  // ---- 站点 UI 配置 ----

  /** 顶部导航；不配置时由 root folders 自动生成 */
  nav?: NavItem[]
  /** 侧边栏；不配置时回退到 meta.json 页面树 */
  sidebar?: SidebarConfig
  /** 右侧目录 */
  outline?: OutlineConfig
  /** 界面文案 */
  ui?: UiText
  /** 全局页脚 */
  footer?: FooterConfig
  /** 设计 token */
  tokens?: DesignTokens
  /** Markdown 行为 */
  markdown?: {
    lineNumbers?: boolean
    containers?: Record<string, string>
    remarkPlugins?: unknown[]
    rehypePlugins?: unknown[]
  }

  /** 构建期钩子（可简写为顶层字段） */
  hooks?: ConfigHooks
  transformPageData?: ConfigHooks['transformPageData']
  transformHead?: ConfigHooks['transformHead']
}

const DEFAULT_UI: Required<UiText> = {
  searchPlaceholder: '搜索文档…',
  sidebarMenuLabel: '页面导航',
  homeLinkLabel: '首页',
  editLink: '在 GitHub 编辑',
  lastUpdated: '最后更新于',
  prev: '上一篇',
  next: '下一篇',
  notFound: '页面不存在',
  backToHome: '返回首页',
}

/** 组装给浏览器侧的 UI 配置 */
function buildClientConfig(opts: FumadocsSourceOptions): ClientConfig {
  return {
    nav: opts.nav ?? [],
    sidebar: opts.sidebar,
    outline: opts.outline ?? { range: [2, 3] },
    ui: { ...DEFAULT_UI, ...(opts.ui ?? {}) },
    footer: opts.footer,
    tokens: opts.tokens,
    markdown: {
      lineNumbers: opts.markdown?.lineNumbers ?? false,
      containers: opts.markdown?.containers ?? {},
    },
  }
}

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

function prettify(name: string): string {
  return name
    .replace(/[-_]/g, ' ')
    .replace(/(\b\w)/g, (c) => c.toUpperCase())
}

/** override object form: { "page-name": { title, description, icon, pages, ... } } */
interface MetaOverride {
  title?: string
  description?: string
  icon?: string
  root?: boolean
  defaultOpen?: boolean
  /** present → inline (virtual) folder with the given page list */
  pages?: MetaEntry[]
}

type MetaEntry = string | Record<string, MetaOverride>

interface DirMeta {
  title?: string
  description?: string
  icon?: string
  root?: boolean
  defaultOpen?: boolean
  pages?: MetaEntry[]
  /** 仅根 meta.json 有意义：一级目录显示顺序，按目录名匹配 */
  order?: string[]
}

/** map a single-key override object / separator object to (name, override) */
function entryKey(entry: MetaEntry): { name: string; override?: MetaOverride } | null {
  if (typeof entry === 'string') return { name: entry }
  const keys = Object.keys(entry)
  if (keys.length !== 1) return null
  return { name: keys[0], override: entry[keys[0]] }
}

function readMeta(dir: string): DirMeta | null {
  const p = path.join(dir, 'meta.json')
  if (!fs.existsSync(p)) return null
  try {
    return JSON.parse(fs.readFileSync(p, 'utf8')) as DirMeta
  } catch {
    return null
  }
}

function slugFromFile(relFile: string): string {
  let base = relFile.replace(/\.(md|mdx)$/i, '')
  if (path.posix.basename(base) === 'index') {
    base = path.posix.dirname(base)
  }
  if (base === '.') base = ''
  return base
}

// ---------------------------------------------------------------------------
// git helpers (last modified time)
// ---------------------------------------------------------------------------

const gitTimeCache = new Map<string, number | undefined>()
let isGitRepo: boolean | null = null

function gitLastModified(absFile: string): number | undefined {
  if (isGitRepo === null) {
    const probe = spawnSync('git', ['rev-parse', '--is-inside-work-tree'], { encoding: 'utf8' })
    isGitRepo = probe.status === 0 && probe.stdout.trim() === 'true'
    if (!isGitRepo) return undefined
  }
  if (!isGitRepo) return undefined
  if (gitTimeCache.has(absFile)) return gitTimeCache.get(absFile)
  let ts: number | undefined
  try {
    const out = spawnSync('git', ['log', '-1', '--format=%ct', '--', absFile], { encoding: 'utf8' })
    const n = Number.parseInt(out.stdout.trim(), 10)
    if (Number.isFinite(n) && n > 0) ts = n * 1000
  } catch {
    /* no git available */
  }
  gitTimeCache.set(absFile, ts)
  return ts
}

// ---------------------------------------------------------------------------
// markdown parsing (TOC + search text)
// ---------------------------------------------------------------------------

const parser = unified()
  .use(remarkParse as never)
  .use(remarkGfm as never)
  .use(remarkMath as never)
  .use(remarkFrontmatter as never, ['yaml', 'toml'] as never)

function parseMdast(source: string): Root | null {
  try {
    return parser.parse(source) as unknown as Root
  } catch {
    return null
  }
}

function extractToc(mdast: Root): TocItem[] {
  const slugger = new GithubSlugger()
  const toc: TocItem[] = []
  visit(mdast, 'heading', (node: Heading) => {
    const text = mdastToString(node).trim()
    if (!text) return
    const id = slugger.slug(text)
    if (node.depth >= 2 && node.depth <= 3) {
      toc.push({ title: text, url: `#${id}`, depth: node.depth })
    }
  })
  return toc
}

function inlineText(children: PhrasingContent[]): string {
  return mdastToString({ type: 'root', children: children as never } as never).trim()
}

function extractSearchEntries(mdast: Root, page: PageData, pageTitle: string): SearchEntry[] {
  const slugger = new GithubSlugger()
  const entries: SearchEntry[] = []
  const baseUrl = `/docs${page.slug ? `/${page.slug}` : ''}`

  entries.push({
    id: `page:${page.slug}`,
    type: 'page',
    url: baseUrl,
    title: pageTitle,
    content: page.description ?? '',
    locale: page.locale,
  })

  let currentHeading = ''
  let currentHeadingId = ''
  let buf: string[] = []
  let chunkIdx = 0

  const flush = () => {
    const text = buf.join('\n').trim()
    buf = []
    if (!text) return
    if (currentHeading) {
      entries.push({
        id: `heading:${page.slug}:${currentHeadingId}`,
        type: 'heading',
        url: `${baseUrl}#${currentHeadingId}`,
        title: currentHeading,
        heading: pageTitle,
        content: text.slice(0, 600),
        locale: page.locale,
      })
    } else {
      const prev = entries[entries.length - 1]
      if (prev && prev.type === 'page') prev.content = `${prev.content} ${text}`.trim().slice(0, 600)
      else
        entries.push({
          id: `text:${page.slug}:${chunkIdx++}`,
          type: 'text',
          url: baseUrl,
          title: pageTitle,
          content: text.slice(0, 600),
          locale: page.locale,
        })
    }
  }

  visit(mdast, (node: unknown) => {
    const n = node as { type: string; depth?: number; children?: PhrasingContent[] }
    if (n.type === 'heading') {
      flush()
      const heading = n as unknown as Heading
      const text = mdastToString(heading).trim()
      const id = slugger.slug(text)
      if (heading.depth === 2) {
        currentHeading = text
        currentHeadingId = id
      } else if (heading.depth === 3 && !currentHeading) {
        currentHeading = text
        currentHeadingId = id
      }
      return
    }
    if (n.type === 'code') return
    if (['paragraph', 'list', 'table', 'blockquote'].includes(n.type)) {
      const text = mdastToString(node).trim()
      if (text) buf.push(text)
    }
  })
  flush()
  return entries
}

// ---------------------------------------------------------------------------
// page tree builder (fumadocs meta.json compatible)
// ---------------------------------------------------------------------------

interface ScanContext {
  contentRoot: string // absolute content/docs dir
  scanDir: string // absolute dir this locale's tree is built from
  prefix: string // slug prefix, '' for default locale
  skipLocaleDirs: boolean // true when scanning default locale: hide locale sub-dirs
  localeCodes: Set<string>
  pages: Map<string, PageData> // slug -> data
}

function scanPage(ctx: ScanContext, absFile: string, locale: string): PageData {
  const relToScan = path.relative(ctx.scanDir, absFile).split(path.sep).join('/')
  const relSlug = slugFromFile(relToScan)
  const slug = ctx.prefix ? (relSlug ? `${ctx.prefix}/${relSlug}` : ctx.prefix) : relSlug
  const cached = ctx.pages.get(slug)
  if (cached) return cached

  const raw = fs.readFileSync(absFile, 'utf8')
  const { content, data } = matter(raw)
  const mdast = parseMdast(content)
  const toc = mdast ? extractToc(mdast) : []
  const relToContent = path.relative(ctx.contentRoot, absFile).split(path.sep).join('/')
  const title = (data.title as string) ?? prettify(path.basename(slug || 'index'))

  // frontmatter layout overrides (VitePress parity)
  const asideRaw = data.aside
  const aside: PageData['aside'] =
    asideRaw === false ? false : asideRaw === 'left' || asideRaw === 'right' ? asideRaw : undefined

  const outlineRaw = data.outline
  const outline: PageData['outline'] =
    outlineRaw === false
      ? false
      : Array.isArray(outlineRaw) && outlineRaw.length === 2
        ? [Number(outlineRaw[0]), Number(outlineRaw[1])]
        : undefined

  const page: PageData = {
    slug,
    locale,
    file: `/${CONTENT_ROOT}/${relToContent}`,
    title,
    description: data.description as string | undefined,
    toc,
    icon: data.icon as string | undefined,
    full: data.full === true,
    lastModified: gitLastModified(absFile),
    frontmatter: data as Record<string, unknown>,
    aside,
    outline,
    pageClass: data.pageClass as string | undefined,
    layout: data.layout as string | undefined,
    head: Array.isArray(data.head) ? (data.head as unknown[]) : undefined,
  }
  ctx.pages.set(slug, page)
  return page
}

function buildFolderChildren(ctx: ScanContext, dir: string, locale: string): PageTreeNode[] {
  const meta = readMeta(dir)
  const entries = fs.readdirSync(dir, { withFileTypes: true })
  const isContentRoot = path.resolve(dir) === path.resolve(ctx.contentRoot)
  const skipDir = (name: string) =>
    ctx.skipLocaleDirs && isContentRoot && ctx.localeCodes.has(name)
  const files = entries
    .filter((e) => e.isFile() && /\.(md|mdx)$/i.test(e.name))
    .map((e) => path.join(dir, e.name))
  const folders = entries
    .filter((e) => e.isDirectory() && !skipDir(e.name))
    .map((e) => path.join(dir, e.name))

  const pageNode = (absFile: string, override?: MetaOverride): PageTreeNode => {
    const page = scanPage(ctx, absFile, locale)
    const base = path.basename(absFile).replace(/\.(md|mdx)$/i, '')
    return {
      type: 'page',
      name: base === 'index' ? path.basename(path.dirname(absFile)) || 'index' : base,
      url: `/docs${page.slug ? `/${page.slug}` : ''}`,
      title: override?.title ?? page.title,
      description: override?.description ?? page.description,
      icon: override?.icon ?? page.icon,
    }
  }

  const folderNode = (absFolder: string, override?: MetaOverride): PageTreeNode => {
    const name = path.basename(absFolder)
    const subMeta = readMeta(absFolder)
    const children = buildFolderChildren(ctx, absFolder, locale)
    const indexChild = children.find((c) => c.type === 'page' && c.name === 'index')
    const folderIndexPage = fs.existsSync(path.join(absFolder, 'index.md'))
      ? scanPage(ctx, path.join(absFolder, 'index.md'), locale)
      : undefined
    const isRoot = override?.root ?? subMeta?.root
    return {
      type: 'folder',
      name,
      url: folderIndexPage ? `/docs/${folderIndexPage.slug}` : undefined,
      title: override?.title ?? subMeta?.title ?? prettify(name),
      description: override?.description ?? subMeta?.description,
      icon: override?.icon ?? subMeta?.icon,
      root: isRoot,
      // root folders default to open; everything else defaults to closed so
      // sidebar tree stays compact (user can still expand per-folder).
      defaultOpen: override?.defaultOpen ?? subMeta?.defaultOpen ?? (isRoot === true),
      children,
      index: folderIndexPage?.slug ?? (indexChild as { url?: string } | undefined)?.url?.replace('/docs/', ''),
    }
  }

  /** inline virtual folder from a meta.json override with its own pages list */
  const inlineFolderNode = (name: string, override: MetaOverride): PageTreeNode => {
    const children = buildList(override.pages ?? null)
    const indexChild = children.find((c) => c.type === 'page' && c.name === 'index')
    return {
      type: 'folder',
      name,
      url: (indexChild as { url?: string } | undefined)?.url,
      title: override.title ?? prettify(name),
      description: override.description,
      icon: override.icon,
      root: override.root,
      defaultOpen: override.defaultOpen ?? (override.root === true),
      children,
    }
  }

  const containsPage = (nodes: PageTreeNode[]): boolean =>
    nodes.some(
      (node) =>
        node.type === 'page' ||
        (node.type === 'folder' && containsPage(node.children ?? [])),
    )

  /** build an ordered node list, optionally following an explicit entries list */
  function buildList(entries: MetaEntry[] | null): PageTreeNode[] {
    const ordered: PageTreeNode[] = []
    const listed = new Set<string>()

    const pushFolder = (absFolder: string, override?: MetaOverride) => {
      const node = folderNode(absFolder, override)
      // assets/snippets 等只存放资源的目录不应作为空文档分组出现在侧栏。
      if (node.url || containsPage(node.children ?? [])) ordered.push(node)
    }

    const findFile = (name: string): string | undefined =>
      files.find((f) => path.basename(f).replace(/\.(md|mdx)$/i, '') === name)
    const findFolder = (name: string): string | undefined =>
      folders.find((f) => path.basename(f) === name)

    if (entries?.length) {
      for (const rawEntry of entries) {
        const parsed = entryKey(rawEntry)
        if (!parsed) continue
        let name = parsed.name
        const override = parsed.override

        // separator object form: { "---": "label" }
        if (typeof rawEntry !== 'string' && name === '---') {
          ordered.push({ type: 'separator', name: String(override ?? '') })
          continue
        }
        if (typeof rawEntry === 'string') {
          if (rawEntry === '...') continue // expanded below
          if (rawEntry === '---') {
            ordered.push({ type: 'separator', name: '' })
            continue
          }
          if (rawEntry.startsWith('---') && rawEntry.endsWith('---') && rawEntry.length > 6) {
            ordered.push({ type: 'separator', name: rawEntry.slice(3, -3) })
            continue
          }
          if (rawEntry.startsWith('!')) name = rawEntry.slice(1)
        }

        if (override?.pages) {
          // inline folder (may or may not exist on disk)
          listed.add(name)
          ordered.push(inlineFolderNode(name, override))
          continue
        }

        const absFile = findFile(name)
        const absFolder = findFolder(name)
        if (absFile) {
          listed.add(name)
          ordered.push(pageNode(absFile, override))
        } else if (absFolder) {
          listed.add(name)
          pushFolder(absFolder, override)
        }
      }
      // "..." -> everything not explicitly listed
      for (const f of files) {
        const name = path.basename(f).replace(/\.(md|mdx)$/i, '')
        if (!listed.has(name)) ordered.push(pageNode(f))
      }
      for (const d of folders) {
        const name = path.basename(d)
        if (!listed.has(name)) pushFolder(d)
      }
      return ordered
    }

    // no explicit list: natural order
    for (const f of files) ordered.push(pageNode(f))
    for (const d of folders) pushFolder(d)
    return ordered
  }

  return buildList(meta?.pages ?? null)
}

// ---------------------------------------------------------------------------
// per-locale scan
// ---------------------------------------------------------------------------

function buildLocaleData(
  cwd: string,
  code: string | null, // null = default locale (root content, locale dirs skipped)
  localeCodes: Set<string>,
): SourceData {
  const contentRoot = path.join(cwd, CONTENT_ROOT)
  if (!fs.existsSync(contentRoot)) return { pages: [], tree: [], searchIndex: [] }

  const scanDir = code ? path.join(contentRoot, code) : contentRoot
  if (code && !fs.existsSync(scanDir)) return { pages: [], tree: [], searchIndex: [] }

  const ctx: ScanContext = {
    contentRoot,
    scanDir,
    prefix: code ?? '',
    skipLocaleDirs: code === null,
    localeCodes,
    pages: new Map(),
  }
  const locale = code ?? 'default'

  const tree = buildFolderChildren(ctx, scanDir, locale)

  // 一级目录顺序：根 meta.json 的 `order` 字段，不写则沿用 pages 的自然顺序
  const rootOrder = readMeta(scanDir)?.order
  const orderedTree = Array.isArray(rootOrder)
    ? sortRootFolders(
        tree,
        rootOrder.filter((x): x is string => typeof x === 'string'),
        locale,
      )
    : tree

  // ensure every page has been parsed (folders may not be referenced by meta.json)
  const walk = (dir: string) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (
        e.isDirectory() &&
        !(code === null && dir === contentRoot && localeCodes.has(e.name))
      ) {
        walk(path.join(dir, e.name))
      } else if (/\.(md|mdx)$/i.test(e.name)) {
        scanPage(ctx, path.join(dir, e.name), locale)
      }
    }
  }
  walk(scanDir)

  const searchIndex: SearchEntry[] = []
  for (const page of ctx.pages.values()) {
    const raw = fs.readFileSync(path.join(cwd, page.file), 'utf8')
    const { content, data } = matter(raw)
    const mdast = parseMdast(content)
    const title = (data.title as string) ?? page.title
    if (mdast) searchIndex.push(...extractSearchEntries(mdast, page, title))
  }

  return { pages: [...ctx.pages.values()], tree: orderedTree, searchIndex }
}

function scanContent(cwd: string, opts: FumadocsSourceOptions): SourceRoot {
  const localeList = opts.i18n?.locales ?? []
  const defaultLocale = opts.i18n?.defaultLocale ?? localeList[0]?.code ?? 'default'
  const localeCodes = new Set(localeList.map((l) => l.code))
  localeCodes.delete(defaultLocale) // default locale may live at the root

  const byLocale: Record<string, SourceData> = {}
  byLocale[defaultLocale] = buildLocaleData(cwd, null, localeCodes)
  for (const l of localeList) {
    if (l.code === defaultLocale) continue
    byLocale[l.code] = buildLocaleData(cwd, l.code, localeCodes)
  }

  const pages = Object.values(byLocale).flatMap((d) => d.pages)

  return {
    site: {
      url: (opts.site?.url ?? 'http://localhost:5173').replace(/\/$/, ''),
      title: opts.site?.title ?? 'Docs',
      description:
        opts.site?.description ??
        'Vue 3 + TSX 文档站 — MDX, page tree, full-text search, code highlighting, dark mode.',
      editLink: opts.editLink,
      banner: opts.site?.banner,
      head: opts.site?.head,
      lang: opts.site?.lang,
      base: opts.site?.base,
    },
    config: buildClientConfig(opts),
    locales: [
      { code: defaultLocale, name: localeList.find((l) => l.code === defaultLocale)?.name ?? defaultLocale, isDefault: true },
      ...localeList.filter((l) => l.code !== defaultLocale).map((l) => ({ code: l.code, name: l.name, isDefault: false })),
    ],
    defaultLocale,
    byLocale,
    pages,
  }
}

/**
 * 应用用户钩子：transformPageData 改写页面、transformHead 追加 head 标签。
 * 钩子可能是异步的，因此这个步骤必须在 await 之后再产出 virtual:source。
 */
async function applyHooks(root: SourceRoot, opts: FumadocsSourceOptions): Promise<void> {
  const transformPageData = opts.hooks?.transformPageData ?? opts.transformPageData
  const transformHead = opts.hooks?.transformHead ?? opts.transformHead
  if (!transformPageData && !transformHead) return

  const extraHead: HeadConfig[] = []

  if (transformPageData) {
    for (const locale of Object.keys(root.byLocale)) {
      const data = root.byLocale[locale]
      for (let i = 0; i < data.pages.length; i++) {
        const page = data.pages[i]
        try {
          const next = await transformPageData(page as never)
          if (next) data.pages[i] = { ...page, ...(next as unknown as PageData) }
        } catch (e) {
          console.warn(`[fumadocs-source] transformPageData failed for /${page.slug}:`, (e as Error).message)
        }
      }
      // 树节点的标题 / 描述同步跟随页面变化
      const sync = (nodes: PageTreeNode[]) => {
        for (const n of nodes) {
          if (n.type === 'page' && n.url) {
            const slug = n.url.replace(/^\/docs\/?/, '').replace(/\/$/, '')
            const p = data.pages.find((x) => x.slug === slug)
            if (p) {
              n.title = p.title
              n.description = p.description
              n.icon = p.icon
            }
          }
          if (n.children) sync(n.children)
        }
      }
      sync(data.tree)
    }
    root.pages = Object.values(root.byLocale).flatMap((d) => d.pages)
  }

  if (transformHead) {
    for (const page of root.pages) {
      try {
        const head = await transformHead(page as never)
        if (head && Array.isArray(head) && head.length) {
          extraHead.push(...head)
          page.head = [...(page.head ?? []), ...head]
        }
      } catch (e) {
        console.warn(`[fumadocs-source] transformHead failed for /${page.slug}:`, (e as Error).message)
      }
    }
  }

  if (extraHead.length && Array.isArray(root.site.head)) {
    root.site.head = [...root.site.head, ...extraHead]
  }
}

// ---------------------------------------------------------------------------
// root folder ordering (root `meta.json` -> `order`)
// ---------------------------------------------------------------------------

/**
 * 按根 `meta.json` 的 `order` 字段重排页面树里的一级目录。
 *
 * 直接改树而不是在组件层排序，是为了让侧栏、分类下拉、搜索、上一篇/下一篇
 * 全部看到同一个顺序。列在前面的按数组顺序走，其余分类保持原有相对顺序追加
 * 到末尾 —— 这样新增分类时忘了写进 order 也不会消失。
 */
function sortRootFolders(tree: PageTreeNode[], order: string[], locale: string): PageTreeNode[] {
  if (order.length === 0) return tree

  const rank = new Map(order.map((name, i) => [name, i]))
  const known = new Set<string>()
  for (const n of tree) {
    if (n.type === 'folder' && n.root) known.add(n.name)
  }

  const unknown = order.filter((name) => !known.has(name))
  if (unknown.length) {
    console.warn(
      `[fumadocs-source] content/docs/meta.json 的 order 忽略了不存在的分类（${locale}）：${unknown.join(', ')}`,
    )
  }

  // 未列出的 rank 为 Infinity，再按原下标兜底 —— 排序稳定，未列出的保持原相对次序
  return tree
    .map((node, i) => ({ node, i }))
    .sort((a, b) => {
      const ra =
        a.node.type === 'folder' && a.node.root ? (rank.get(a.node.name) ?? Infinity) : Infinity
      const rb =
        b.node.type === 'folder' && b.node.root ? (rank.get(b.node.name) ?? Infinity) : Infinity
      return ra !== rb ? ra - rb : a.i - b.i
    })
    .map((x) => x.node)
}

// ---------------------------------------------------------------------------
// generated files: llms.txt / sitemap / robots / routes / OG images
// ---------------------------------------------------------------------------

function generateLlmsTxt(data: SourceData, site: SiteInfo): string {
  const lines: string[] = [`# ${site.title}`, '', site.description, '']
  const walk = (nodes: PageTreeNode[], depth = 0) => {
    for (const node of nodes) {
      const pad = '  '.repeat(depth)
      if (node.type === 'separator') continue
      if (node.type === 'folder') {
        lines.push(`${pad}- ${node.title ?? node.name}`)
        if (node.children) walk(node.children, depth + 1)
      } else {
        lines.push(`${pad}- [${node.title ?? node.name}](${node.url})`)
      }
    }
  }
  walk(data.tree)
  lines.push('', '## Pages', '')
  for (const page of data.pages) {
    const url = `/docs${page.slug ? `/${page.slug}` : ''}`
    lines.push(`- [${page.title}](${url})`)
    if (page.description) lines.push(`  ${page.description}`)
  }
  return lines.join('\n') + '\n'
}

function pageUrl(slug: string): string {
  return `/docs${slug ? `/${slug}` : ''}`
}

function generateSitemap(root: SourceRoot): string {
  const urls = ['/', ...root.pages.map((p) => pageUrl(p.slug))]
  const today = new Date().toISOString().slice(0, 10)
  const body = urls
    .map((u) => `  <url>\n    <loc>${root.site.url}${u}</loc>\n    <lastmod>${today}</lastmod>\n  </url>`)
    .join('\n')
  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${body}\n</urlset>\n`
}

function generateRobots(site: SiteInfo): string {
  return `User-agent: *\nAllow: /\n\nSitemap: ${site.url}/sitemap.xml\n`
}

// ---- OG image generation (SVG -> PNG) -------------------------------------

function escapeXml(s: string): string {
  return s.replace(/[<>&'"]/g, (c) =>
    ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', "'": '&apos;', '"': '&quot;' })[c] as string,
  )
}

function wrapText(t: string, maxChars: number, maxLines: number): string[] {
  const chars = Array.from(t)
  const lines: string[] = []
  for (let i = 0; i < chars.length && lines.length < maxLines; i += maxChars) {
    lines.push(chars.slice(i, i + maxChars).join(''))
  }
  if (chars.length > maxLines * maxChars && lines.length === maxLines) {
    lines[maxLines - 1] = Array.from(lines[maxLines - 1]).slice(0, -1).join('') + '…'
  }
  return lines
}

function ogSvg(root: SourceRoot, title: string, description: string | undefined, crumb: string): string {
  const titleLines = wrapText(title, 18, 2)
  const descLines = description ? wrapText(description, 42, 1) : []
  const titleSpans = titleLines
    .map(
      (l, i) =>
        `<text x="96" y="${270 + i * 84}" font-size="68" font-weight="700" fill="#f6f1ff">${escapeXml(l)}</text>`,
    )
    .join('\n  ')
  const descY = 270 + titleLines.length * 84 + 24
  const descSpans = descLines
    .map(
      (l, i) =>
        `<text x="96" y="${descY + i * 44}" font-size="30" fill="#b3a7c9">${escapeXml(l)}</text>`,
    )
    .join('\n  ')
  return `<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="630">
  <defs>
    <linearGradient id="bg" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0" stop-color="#14101c"/>
      <stop offset="1" stop-color="#241a35"/>
    </linearGradient>
  </defs>
  <rect width="1200" height="630" fill="url(#bg)"/>
  <circle cx="1050" cy="80" r="220" fill="#8b6fd6" fill-opacity="0.18"/>
  <circle cx="120" cy="580" r="160" fill="#a78bfa" fill-opacity="0.14"/>
  <rect x="48" y="48" width="1104" height="534" rx="24" fill="none" stroke="#8b6fd6" stroke-opacity="0.4" stroke-width="2"/>
  <text x="96" y="150" font-size="34" font-weight="600" fill="#b9a7ff">${escapeXml(root.site.title)}</text>
  <text x="1104" y="150" text-anchor="end" font-size="26" fill="#7d7295">${escapeXml(crumb)}</text>
  ${titleSpans}
  ${descSpans}
  <text x="96" y="540" font-size="26" fill="#7d7295">${escapeXml(root.site.url)}</text>
</svg>`
}

type ResvgClass = new (svg: string, opts?: unknown) => { render: () => { asPng: () => Uint8Array } }

async function generateOgImages(root: SourceRoot, outDir: string): Promise<string[]> {
  let Resvg: ResvgClass | null = null
  try {
    const mod = (await import('@resvg/resvg-js')) as unknown as { Resvg: ResvgClass }
    Resvg = mod.Resvg
  } catch {
    console.warn('[fumadocs-source] @resvg/resvg-js unavailable — skipping OG images')
    return []
  }

  const written: string[] = []
  const ogDir = path.join(outDir, 'og')
  fs.mkdirSync(ogDir, { recursive: true })

  const ResvgCtor = Resvg
  const render = (svg: string, file: string) => {
    if (!ResvgCtor) return
    const resvg = new ResvgCtor(svg, {
      fitTo: { mode: 'width', value: 1200 },
      font: {
        loadSystemFonts: true,
        fontDirs: ['C:\\Windows\\Fonts', '/usr/share/fonts', '/System/Library/Fonts'],
        defaultFontFamily: 'Microsoft YaHei',
      },
    })
    fs.writeFileSync(path.join(ogDir, file), Buffer.from(resvg.render().asPng()))
    written.push(`og/${file}`)
  }

  // site card for home / fallback
  render(
    ogSvg(root, root.site.title, root.site.description, ''),
    'index.png',
  )

  for (const page of root.pages) {
    const file = `${page.slug.replace(/\//g, '-') || 'index'}.png`
    render(ogSvg(root, page.title, page.description, pageUrl(page.slug)), file)
  }
  return written
}

// ---------------------------------------------------------------------------
// docgen injection — API reference pages merged into the content pipeline
// ---------------------------------------------------------------------------

function injectApi(root: SourceRoot, pages: ApiPage[], opts: DocgenOptions, defaultLocale: string): void {
  const locale = opts.locale ?? defaultLocale
  const data = root.byLocale[locale]
  if (!data) return

  // drop previously injected pages (re-scan) before merging
  const slugRoot = opts.slug ?? 'api'
  data.pages = data.pages.filter((p) => !p.api)
  data.tree = data.tree.filter((n) => !(n.type === 'folder' && n.name === slugRoot))
  data.searchIndex = data.searchIndex.filter((e) => !e.url.startsWith(`/docs/${slugRoot}`))

  const nodes: PageTreeNode[] = pages.map((p) => ({
    type: 'page',
    name: p.data.name,
    url: `/docs/${p.slug}`,
    title: p.title,
  }))
  data.tree.push({
    type: 'folder',
    name: slugRoot,
    title: opts.title ?? 'API 参考',
    url: nodes[0]?.url,
    defaultOpen: false,
    children: nodes,
  })

  for (const p of pages) {
    const page: PageData = {
      slug: p.slug,
      locale,
      file: '',
      title: p.title,
      description: p.description,
      toc: p.data.toc,
      api: p.data,
    }
    data.pages.push(page)
    data.searchIndex.push({
      id: `page:${p.slug}`,
      type: 'page',
      url: `/docs/${p.slug}`,
      title: p.title,
      content: p.description ?? '',
      locale,
    })
  }
  root.pages = Object.values(root.byLocale).flatMap((d) => d.pages)
}

// ---------------------------------------------------------------------------
// plugin
// ---------------------------------------------------------------------------

export function fumadocsSource(opts: FumadocsSourceOptions = {}): Plugin {
  let cwd = process.cwd()
  let root: SourceRoot
  let viteConfig: ResolvedConfig | undefined

  let apiPages: ApiPage[] = []
  const applyDocgen = () => {
    if (opts.docgen && apiPages.length) injectApi(root, apiPages, opts.docgen, root.defaultLocale)
  }
  // 串行化重扫，避免并发 hook 交叉修改同一份 root
  let scanChain: Promise<void> = Promise.resolve()
  const rescan = (): Promise<void> => {
    scanChain = scanChain.then(async () => {
      root = scanContent(cwd, opts)
      applyDocgen()
      await applyHooks(root, opts)
    })
    return scanChain
  }
  rescan()

  // kick off TypeDoc once; re-merge when it lands (dev + build await this)
  const docgenDone: Promise<void> | null = opts.docgen
    ? generateApiPages(opts.docgen)
        .then(async (pages) => {
          apiPages = pages
          await rescan()
          console.log(`[fumadocs-source] docgen: ${pages.length} API pages generated`)
        })
        .catch((e) => {
          console.warn('[fumadocs-source] docgen failed:', (e as Error).message)
        })
    : null

  const virtualCode = () =>
    `// generated by fumadocs-source plugin\nexport const source = ${JSON.stringify(root)};\n`

  return {
    name: 'fumadocs-source',
    resolveId(id) {
      if (id === VIRTUAL_SOURCE) return RESOLVED_SOURCE
    },
    load(id) {
      if (id === RESOLVED_SOURCE) return virtualCode()
    },
    configResolved(config) {
      viteConfig = config
    },
    async buildStart() {
      // build: make sure API pages exist before bundling starts
      if (docgenDone) await docgenDone
      await rescan()
    },
    async configureServer(server: ViteDevServer) {
      // dev: wait for TypeDoc so the first page load already has API pages
      if (docgenDone) await docgenDone
      await rescan()
      const reload = (file: string) => {
        const rel = path.relative(cwd, file)
        if (!rel.startsWith(CONTENT_ROOT)) return
        void rescan().then(() => {
          const mod = server.moduleGraph.getModuleById(RESOLVED_SOURCE)
          if (mod) {
            server.moduleGraph.invalidateModule(mod)
          }
          server.ws.send({ type: 'full-reload' })
        })
      }
      server.watcher.on('change', reload)
      server.watcher.on('add', reload)
      server.watcher.on('unlink', reload)

      const text = (body: string, type = 'text/plain; charset=utf-8') =>
        (_req: unknown, res: { setHeader: (k: string, v: string) => void; end: (b: string) => void }) => {
          res.setHeader('Content-Type', type)
          res.end(body)
        }

      // dev middlewares for generated files
      server.middlewares.use('/llms.txt', text(generateLlmsTxt(root.byLocale[root.defaultLocale], root.site)))
      server.middlewares.use('/sitemap.xml', text(generateSitemap(root), 'application/xml; charset=utf-8'))
      server.middlewares.use('/robots.txt', text(generateRobots(root.site)))
      server.middlewares.use(
        '/routes.json',
        text(JSON.stringify(['/', ...root.pages.map((p) => pageUrl(p.slug))]), 'application/json; charset=utf-8'),
      )
    },
    generateBundle() {
      this.emitFile({ type: 'asset', fileName: 'llms.txt', source: generateLlmsTxt(root.byLocale[root.defaultLocale], root.site) })
      for (const l of root.locales) {
        if (!l.isDefault && root.byLocale[l.code]?.pages.length) {
          this.emitFile({ type: 'asset', fileName: `llms-${l.code}.txt`, source: generateLlmsTxt(root.byLocale[l.code], root.site) })
        }
      }
      this.emitFile({ type: 'asset', fileName: 'sitemap.xml', source: generateSitemap(root) })
      this.emitFile({ type: 'asset', fileName: 'robots.txt', source: generateRobots(root.site) })
      this.emitFile({
        type: 'asset',
        fileName: 'routes.json',
        source: JSON.stringify(['/', ...root.pages.map((p) => pageUrl(p.slug))]),
      })
    },
    async closeBundle() {
      if (opts.og === false) return
      const outDir = viteConfig?.build?.outDir ?? 'dist'
      const abs = path.isAbsolute(outDir) ? outDir : path.join(cwd, outDir)
      try {
        const files = await generateOgImages(root, abs)
        if (files.length) console.log(`[fumadocs-source] generated ${files.length} OG images`)
      } catch (e) {
        console.warn('[fumadocs-source] OG image generation failed:', (e as Error).message)
      }
    },
  }
}
