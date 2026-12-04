// Moves categories and products onto the tree in data/category-migration.json.
// Dry run by default (writes reports/category-migration.md). --apply backs up to backups/ first, --restore <file> undoes it.
const fs = require("fs");
const path = require("path");
const mongoose = require("mongoose");
const connectDB = require("../src/config/db");
const Category = require("../src/models/Category");
const Product = require("../src/models/Product");
const config = require("../data/category-migration.json");

const args = process.argv.slice(2);
const APPLY = args.includes("--apply");
const RESTORE = args.includes("--restore") ? args[args.indexOf("--restore") + 1] : null;
const ROOT = path.join(__dirname, "..");

// Keep the dry run read-only: Mongoose otherwise builds missing indexes on connect
if (!APPLY && !RESTORE) mongoose.set("autoIndex", false);

const planCategories = (existing) => {
  const bySlug = Object.fromEntries(existing.map((c) => [c.slug, c]));
  const used = new Set();
  const nodes = [];
  const problems = [];

  const add = (node, parentSlug, index) => {
    const doc = (node.reuse && bySlug[node.reuse]) || bySlug[node.slug] || null;
    const owner = bySlug[node.slug];
    if (doc && owner && owner !== doc) problems.push(`"${node.slug}" is taken by "${owner.name}" while "${node.reuse}" is being renamed to it`);
    if (doc) used.add(String(doc._id));
    nodes.push({ ...node, parentSlug, sort_order: index, doc, path: parentSlug ? `${parentSlug}/${node.slug}` : node.slug });
    (node.children || []).forEach((child, i) => add(child, node.slug, i));
  };
  config.tree.forEach((node, i) => add(node, null, i));
  const obsolete = existing.filter((c) => !used.has(String(c._id)));
  return { nodes, obsolete, problems };
};

const planProducts = (products, existing, nodes) => {
  const catById = Object.fromEntries(existing.map((c) => [String(c._id), c]));
  const nodeByPath = Object.fromEntries(nodes.map((n) => [n.path, n]));
  const nodeByDoc = Object.fromEntries(nodes.filter((n) => n.doc).map((n) => [String(n.doc._id), n]));

  return products.map((p) => {
    const from = catById[String(p.category)];
    const fromSlug = from?.slug || null;
    const rule = config.productRules.find(
      (r) => r.from === fromSlug && (!r.title || new RegExp(r.title, "i").test(p.title))
    );
    let target = null;
    let review = null;
    if (rule) {
      target = nodeByPath[rule.to];
      review = rule.review || null;
      if (!target) review = `Rule points to unknown "${rule.to}"`;
    } else if (from && nodeByDoc[String(from._id)]) {
      const node = nodeByDoc[String(from._id)];
      if (node.children?.length) review = `"${node.name}" now has subcategories; choose one`;
      else target = node;
    } else {
      review = from ? `No place for old category "${from.name}"` : "Had no category";
    }
    return { product: p, from, target, review };
  });
};

const writeReport = ({ nodes, obsolete, problems }, moves, existing) => {
  const lines = [];
  const counts = {};
  moves.forEach((m) => {
    const key = m.target ? m.target.path : config.unsorted.slug;
    counts[key] = (counts[key] || 0) + 1;
  });
  const flagged = moves.filter((m) => m.review);
  const created = nodes.filter((n) => !n.doc);
  const renamed = nodes.filter((n) => n.doc && (n.doc.slug !== n.slug || n.doc.name !== n.name));

  lines.push(`# Category migration — ${APPLY ? "applied" : "dry run"}`, "");
  lines.push(`Generated ${new Date().toISOString()}. ${APPLY ? "" : "Nothing has been changed yet."}`, "");
  lines.push("## Summary", "");
  lines.push(`- ${existing.length} existing categories, ${moves.length} products`);
  lines.push(`- ${nodes.length} categories in the new tree: ${nodes.length - created.length} reused, ${created.length} new`);
  lines.push(`- ${renamed.length} reused categories get a new name or URL`);
  lines.push(`- ${obsolete.length} old categories end up empty and are **hidden** (not deleted)`);
  lines.push(`- **${flagged.length} products need your review** (marked ⚠)`);
  if (problems.length) lines.push("", "### Problems", "", ...problems.map((p) => `- ❌ ${p}`));

  lines.push("", "## New category tree", "", "| Category | URL | Source | Products |", "|---|---|---|---|");
  nodes.forEach((n) => {
    const source = !n.doc ? "new" : n.doc.slug === n.slug && n.doc.name === n.name ? "kept" : `renamed from “${n.doc.name}” (/${n.doc.slug})`;
    const label = n.parentSlug ? `&nbsp;&nbsp;↳ ${n.name}` : `**${n.name}**`;
    lines.push(`| ${label} | /${n.slug} | ${source} | ${counts[n.path] || 0} |`);
  });

  lines.push("", "## Product moves", "");
  const groups = {};
  moves.forEach((m) => {
    const key = m.target ? m.target.path : `${config.unsorted.slug} (hidden)`;
    (groups[key] ||= []).push(m);
  });
  const order = [...nodes.map((n) => n.path), `${config.unsorted.slug} (hidden)`];
  order.filter((k) => groups[k]).forEach((key) => {
    const node = nodes.find((n) => n.path === key);
    const parent = node?.parentSlug && nodes.find((n) => n.slug === node.parentSlug && !n.parentSlug);
    lines.push(`### ${node ? (parent ? `${parent.name} › ${node.name}` : node.name) : `${config.unsorted.name} (hidden from shop)`}`, "");
    lines.push("| Product | Was in | Note |", "|---|---|---|");
    groups[key].forEach((m) => {
      const title = m.product.title.replace(/\|/g, "\\|").trim();
      const inactive = m.product.status === 0 ? " _(inactive)_" : "";
      lines.push(`| ${title}${inactive} | ${m.from?.name || "—"} | ${m.review ? `⚠ ${m.review}` : ""} |`);
    });
    lines.push("");
  });

  lines.push("## Old categories that end up empty (hidden, not deleted)", "");
  if (!obsolete.length) lines.push("None.");
  obsolete.forEach((c) => lines.push(`- ${c.name} (/${c.slug})${c.image ? " — has an image" : ""}`));
  lines.push("", "You can delete these from Admin → Categories once you're happy.");

  const file = path.join(ROOT, "reports", "category-migration.md");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, lines.join("\n") + "\n");
  return { file, flagged: flagged.length, created: created.length, renamed: renamed.length };
};

const backup = async () => {
  const data = {
    created_at: new Date().toISOString(),
    database: mongoose.connection.name,
    categories: await Category.collection.find().toArray(),
    products: await Product.collection.find({}, { projection: { category: 1, subcategory: 1 } }).toArray(),
  };
  const file = path.join(ROOT, "backups", `categories-${data.created_at.replace(/[:.]/g, "-")}.json`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(data, null, 2));
  return file;
};

const revive = (doc) => JSON.parse(JSON.stringify(doc), (key, value) =>
  typeof value === "string" && /^[a-f0-9]{24}$/.test(value) && ["_id", "parent", "category", "subcategory"].includes(key)
    ? new mongoose.Types.ObjectId(value)
    : typeof value === "string" && ["createdAt", "updatedAt"].includes(key) ? new Date(value) : value
);

const restore = async (file) => {
  const data = JSON.parse(fs.readFileSync(path.resolve(file), "utf8"));
  if (data.database !== mongoose.connection.name) throw new Error(`Backup is from "${data.database}", connected to "${mongoose.connection.name}"`);
  const categories = data.categories.map(revive);
  const ids = categories.map((c) => c._id);
  await Category.collection.deleteMany({ _id: { $nin: ids } });
  for (const c of categories) await Category.collection.replaceOne({ _id: c._id }, c, { upsert: true });
  for (const p of data.products.map(revive))
    await Product.collection.updateOne({ _id: p._id }, p.subcategory ? { $set: { category: p.category, subcategory: p.subcategory } } : { $set: { category: p.category }, $unset: { subcategory: "" } });
  console.log(`Restored ${categories.length} categories and ${data.products.length} products from ${file}`);
};

const apply = async ({ nodes, obsolete }, moves) => {
  const idByPath = {};
  for (const n of nodes) {
    const parent = n.parentSlug ? idByPath[n.parentSlug] : null;
    const fields = { name: n.name, slug: n.slug, parent, sort_order: n.sort_order, show_in_menu: true };
    if (n.doc) {
      await Category.updateOne({ _id: n.doc._id }, fields);
      idByPath[n.parentSlug ? n.path : n.slug] = n.doc._id;
    } else {
      const doc = await Category.create(fields);
      idByPath[n.parentSlug ? n.path : n.slug] = doc._id;
    }
  }

  let unsortedId = null;
  if (moves.some((m) => !m.target)) {
    const u = await Category.findOneAndUpdate(
      { slug: config.unsorted.slug },
      { name: config.unsorted.name, parent: null, status: 0, show_in_menu: false, sort_order: config.tree.length },
      { upsert: true, returnDocument: "after", setDefaultsOnInsert: true }
    );
    unsortedId = u._id;
  }

  for (const m of moves) {
    const t = m.target;
    const update = !t
      ? { category: unsortedId, subcategory: null }
      : t.parentSlug
        ? { category: idByPath[t.parentSlug], subcategory: idByPath[t.path] }
        : { category: idByPath[t.slug], subcategory: null };
    await Product.updateOne({ _id: m.product._id }, update);
  }

  const keep = new Set(Object.values(idByPath).map(String).concat(unsortedId ? [String(unsortedId)] : []));
  const hide = obsolete.filter((c) => !keep.has(String(c._id)));
  await Category.updateMany({ _id: { $in: hide.map((c) => c._id) } }, { status: 0, show_in_menu: false, parent: null });
};

(async () => {
  await connectDB();
  console.log(`Database: ${mongoose.connection.name}`);
  if (RESTORE) {
    await restore(RESTORE);
    return mongoose.disconnect();
  }

  const existing = await Category.find().lean();
  const products = await Product.find({}, "title category subcategory status").lean();
  const plan = planCategories(existing);
  const moves = planProducts(products, existing, plan.nodes);
  const report = writeReport(plan, moves, existing);

  console.log(`Report: ${report.file}`);
  console.log(`${plan.nodes.length} categories (${report.created} new, ${report.renamed} renamed), ${moves.length} products, ${report.flagged} to review, ${plan.obsolete.length} old categories hidden`);
  if (plan.problems.length) {
    plan.problems.forEach((p) => console.log(`Problem: ${p}`));
    if (APPLY) console.log("Not applying until the problems above are fixed.");
  } else if (APPLY) {
    console.log(`Backup: ${await backup()}`);
    await apply(plan, moves);
    console.log("Applied. Undo with: npm run migrate:categories -- --restore <backup file>");
  } else {
    console.log("Dry run only. Review the report, then run: npm run migrate:categories -- --apply");
  }
  await mongoose.disconnect();
})().catch(async (err) => {
  console.error(err);
  await mongoose.disconnect();
  process.exit(1);
});
