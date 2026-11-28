/**
 * 一键导出静态站数据脚本
 * 读取 Prisma dev.db → 生成 notes.json / categories.json / areas.json / daily-stats.json
 * + 复制 public/uploads/ → public-site/assets/uploads/
 * + 生成 export-meta.json
 *
 * 用法：cd d:\XB && node scripts/export-static.js
 * 前置：npm install (Prisma client 要先 generate)
 */

const { PrismaClient } = require('@prisma/client');
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const prisma = new PrismaClient();

const ROOT = path.resolve(__dirname, '..');
const STATIC_SITE = path.join(ROOT, 'public-site');
const DATA_OUT = path.join(STATIC_SITE, 'data');
const ASSETS_OUT = path.join(STATIC_SITE, 'assets', 'uploads');
const PUBLIC_UPLOADS = path.join(ROOT, 'public', 'uploads');

function parseJsonArray(raw) {
  if (!raw || raw === '[]') return [];
  try { return JSON.parse(raw); } catch { return []; }
}

function fmtDate(isoString) {
  return isoString ? isoString.slice(0, 10) : null; // "2026-09-18"
}

function ensureDir(dir) {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
}

/** 复制目录（增量） */
function copyDirIncremental(src, dest) {
  if (!fs.existsSync(src)) return { copied: 0, skipped: 0 };
  ensureDir(dest);
  let copied = 0, skipped = 0;

  function walk(curSrc, curDest) {
    const entries = fs.readdirSync(curSrc, { withFileTypes: true });
    for (const e of entries) {
      const s = path.join(curSrc, e.name);
      const d = path.join(curDest, e.name);
      if (e.isDirectory()) {
        ensureDir(d);
        walk(s, d);
      } else if (e.isFile()) {
        if (!fs.existsSync(d) || fs.statSync(s).mtimeMs > fs.statSync(d).mtimeMs) {
          fs.copyFileSync(s, d);
          copied++;
        } else {
          skipped++;
        }
      }
    }
  }
  walk(src, dest);
  return { copied, skipped };
}

async function main() {
  console.log('🚀 开始导出静态站数据...\n');

  // 0. 同步 PDF.js viewer 资源（Next public 与静态站 vendor）
  try {
    execFileSync(process.execPath, [path.join(__dirname, 'sync-pdfjs-viewer.js')], {
      stdio: 'inherit',
    });
  } catch (e) {
    console.warn('⚠️ PDF.js viewer 资源同步失败，请手动执行 npm run pdfjs:assets');
  }

  // 1. 查所有数据（带关联）
  console.log('📖 查询数据库...');
  const [notesDb, categoriesDb, areasDb, likesDb] = await Promise.all([
    prisma.note.findMany({
      include: {
        category: { include: { knowledgeArea: true } },
        repostOf: { include: { category: { include: { knowledgeArea: true } } } },
      },
      orderBy: [{ pinnedGlobal: 'desc' }, { createdAt: 'desc' }],
    }),
    prisma.category.findMany({
      include: { knowledgeArea: true },
      orderBy: [{ pinned: 'desc' }, { order: 'desc' }, { createdAt: 'asc' }],
    }),
    prisma.knowledgeArea.findMany({
      orderBy: [{ order: 'asc' }, { createdAt: 'asc' }],
    }),
    prisma.like.findMany({ select: { noteId: true } }),
  ]);

  const likedIds = new Set(likesDb.map(l => l.noteId));

  
// 智能清洗笔记 HTML 里的内联颜色样式
// - 去掉纯黑/纯白 (深色/浅色模式都看不清)
// - 保留功能性颜色 (红/绿/蓝/紫)
function normalizeNoteContent(html) {
  if (!html) return html;
  // 去掉所有内联 color style (保留 background-color)
  // style="color: rgb(15, 20, 25); background-color: red" → style="background-color: red"
  let r = html.replace(/style="([^"]*)"/gi, (match, styles) => {
    const parts = styles.split(';').map(s => s.trim()).filter(Boolean);
    const kept = parts.filter(s => {
      const lower = s.toLowerCase();
      // 跳过 color 和 background-color (后面统一在 DOM 层处理)
      if (lower.startsWith('color:')) return false;
      return true;
    });
    if (kept.length === 0) return '';
    return 'style="' + kept.join('; ') + '"';
  });
  // 也去掉 style=''
  r = r.replace(/style=""/gi, '');
  return r;
}

// 2. 格式化 notes → 扁平结构（静态站 app.js 消费格式）
  console.log('📝 格式化 notes.json...');
  const notes = notesDb.map(n => ({
    id: n.id,
    content: normalizeNoteContent(n.content),
    images: parseJsonArray(n.images),
    tags: parseJsonArray(n.tags),
    categoryId: n.categoryId,
    categoryName: n.category?.name ?? null,
    categoryColor: n.category?.color ?? null,
    categoryIcon: n.category?.icon ?? null,
    areaId: n.category?.knowledgeAreaId ?? null,
    areaName: n.category?.knowledgeArea?.name ?? null,
    isFavorite: n.isFavorite,
    // DB 是 snake_case (very_important) → 静态站用 camelCase
    importance: n.importance === 'very_important' ? 'veryImportant' : (n.importance ?? null),
    pinnedGlobal: n.pinnedGlobal,
    reviewAt: n.reviewAt?.toISOString() ?? null,
    hasLiked: likedIds.has(n.id),
    isReposted: !!n.repostOfId,
    repostOfId: n.repostOfId ?? null,
    createdAt: n.createdAt.toISOString(),
    updatedAt: n.updatedAt.toISOString(),
  }));

  // 3. 格式化 categories（带 knowledgeArea 预展开）
  console.log('📁 格式化 categories.json...');
  const categories = categoriesDb.map(c => ({
    id: c.id,
    name: c.name,
    color: c.color,
    icon: c.icon ?? null,
    order: c.order,
    pinned: c.pinned,
    createdAt: c.createdAt.toISOString(),
    knowledgeAreaId: c.knowledgeAreaId ?? null,
    parentId: c.parentId ?? null,
    progressStatus: c.progressStatus,
    knowledgeArea: c.knowledgeArea ? {
      id: c.knowledgeArea.id,
      name: c.knowledgeArea.name,
      icon: c.knowledgeArea.icon ?? null,
      color: c.knowledgeArea.color,
      description: c.knowledgeArea.description ?? null,
      order: c.knowledgeArea.order,
      progressStatus: c.knowledgeArea.progressStatus,
      createdAt: c.knowledgeArea.createdAt.toISOString(),
    } : null,
  }));

  // 4. areas
  console.log('🌳 格式化 areas.json...');
  const areas = areasDb.map(a => ({
    id: a.id,
    name: a.name,
    icon: a.icon ?? null,
    color: a.color,
    description: a.description ?? null,
    order: a.order,
    progressStatus: a.progressStatus,
    createdAt: a.createdAt.toISOString(),
  }));

  // 5. daily-stats（按日期聚合笔记数 + important + veryImportant）
  console.log('📊 生成 daily-stats.json...');
  const stats = {};
  for (const n of notes) {
    const day = fmtDate(n.createdAt);
    if (!day) continue;
    if (!stats[day]) stats[day] = { count: 0, important: 0, veryImportant: 0 };
    stats[day].count++;
    if (n.importance === 'important') stats[day].important++;
    if (n.importance === 'very_important') stats[day].veryImportant++;
  }

  // 6. 写文件
  ensureDir(DATA_OUT);
  fs.writeFileSync(path.join(DATA_OUT, 'notes.json'), JSON.stringify(notes));
  fs.writeFileSync(path.join(DATA_OUT, 'categories.json'), JSON.stringify(categories));
  fs.writeFileSync(path.join(DATA_OUT, 'areas.json'), JSON.stringify(areas));
  fs.writeFileSync(path.join(DATA_OUT, 'daily-stats.json'), JSON.stringify(stats));
  fs.writeFileSync(path.join(DATA_OUT, 'export-meta.json'), JSON.stringify({
    exportedAt: new Date().toISOString(),
    noteCount: notes.length,
  }));
  console.log(`  ✅ notes.json        (${notes.length} 条)`);
  console.log(`  ✅ categories.json   (${categories.length} 条)`);
  console.log(`  ✅ areas.json        (${areas.length} 条)`);
  console.log(`  ✅ daily-stats.json  (${Object.keys(stats).length} 天)`);
  console.log(`  ✅ export-meta.json`);

  // 7. 复制附件（图片 + PDF，增量）
  console.log('\n🖼️  复制 uploads 附件（图片/PDF）...');
  const { copied, skipped } = copyDirIncremental(PUBLIC_UPLOADS, ASSETS_OUT);
  console.log(`  ✅ 新增/更新 ${copied} 个，跳过 ${skipped} 个（已存在且未变）`);

  // PDF 体积预检：GitHub 单文件 100MB 拒绝、50MB 警告
  let pdfCount = 0;
  let pdfBytes = 0;
  (function scanPdf(dir) {
    if (!fs.existsSync(dir)) return;
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) scanPdf(p);
      else if (e.isFile() && /\.pdf$/i.test(e.name)) {
        const size = fs.statSync(p).size;
        pdfCount++;
        pdfBytes += size;
        if (size > 100 * 1024 * 1024) {
          console.warn(`  ❌ ${path.relative(ROOT, p)} 超过 100MB，GitHub 会拒绝该文件`);
        } else if (size > 50 * 1024 * 1024) {
          console.warn(`  ⚠️ ${path.relative(ROOT, p)} 超过 50MB，推送 GitHub 会警告`);
        }
      }
    }
  })(ASSETS_OUT);
  if (pdfCount > 0) {
    console.log(
      `  📄 PDF ${pdfCount} 个，共 ${(pdfBytes / 1024 / 1024).toFixed(2)}MB`
    );
  }

  // 7b. 复制分类图标
  const PUBLIC_ICONS = path.join(ROOT, 'public', 'icons');
  const ICONS_OUT = path.join(STATIC_SITE, 'assets', 'icons');
  if (fs.existsSync(PUBLIC_ICONS)) {
    console.log('\n🎨  复制 icons 图标...');
    const { copied: ic, skipped: is_ } = copyDirIncremental(PUBLIC_ICONS, ICONS_OUT);
    console.log(`  ✅ 新增/更新 ${ic} 个，跳过 ${is_} 个`);
  }

  // 8. 给 app.js 里的 data fetch 加版本号（防浏览器强缓存 notes.json）
  const appJsPath = path.join(STATIC_SITE, 'app.js');
  if (fs.existsSync(appJsPath)) {
    const ts = Date.now();
    let appJs = fs.readFileSync(appJsPath, 'utf8');
    // 先去掉旧的 ?v=xxx，再加新的
    appJs = appJs.replace(/fetch\('data\/([a-z-]+)\.json[^']*'\)/g, `fetch('data/$1.json?v=${ts}')`);
    fs.writeFileSync(appJsPath, appJs, 'utf8');
    console.log(`  ✅ app.js fetch version bumped to ${ts}`);
  }

  console.log(`\n🎉 完成！输出目录：${STATIC_SITE}`);
  console.log(`   下一步：cd public-site && git add -A && git commit -m "sync data ${notes.length}条" && git push origin gh-pages`);

  await prisma.$disconnect();
}

main().catch(err => {
  console.error('❌ 导出失败:', err);
  process.exit(1);
});
