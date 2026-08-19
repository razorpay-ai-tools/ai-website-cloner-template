// Asset downloader for the boat-lifestyle.com root-page clone.
// Namespace: public/sites/boat-lifestyle-com-f25db90f/root-8a5edab2/
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "public", "sites", "boat-lifestyle-com-f25db90f", "root-8a5edab2");

const ASSETS = [
  // brand
  ["brand/boat-logo.svg", "https://www.boat-lifestyle.com/cdn/shop/files/boAt_logo_black_24889e30-925c-4185-a028-9fef497a8e44.svg?v=1732879339"],
  ["brand/favicon.png", "https://www.boat-lifestyle.com/cdn/shop/files/32x32_256x256.png_32x32_2d0995d9-ec86-4c14-b928-71101777194c_96x96.png?v=1647426716"],
  // hero slides (desktop)
  ["hero/boathead-days.png", "https://www.boat-lifestyle.com/cdn/shop/files/boAthead_Days_Desktop_6d71b18a-dd8e-4b11-a392-c81f22bc66df.png?v=1786945016"],
  ["hero/sailor-play.jpg", "https://www.boat-lifestyle.com/cdn/shop/files/Sailor_play_deskto2.jpg?v=1785472002"],
  ["hero/sailor-nav.png", "https://www.boat-lifestyle.com/cdn/shop/files/Sailor_Nav_desktop_2c4ec25f-4ebc-4da1-b167-5f141833cbcd.png?v=1786348645"],
  // product featured images (width capped for grid rendering)
  ["products/airdopes-181-pro.png", "https://cdn.shopify.com/s/files/1/0057/8938/4802/files/Scene_05_Brown.png?v=1717817077&width=500"],
  ["products/rockerz-412.png", "https://cdn.shopify.com/s/files/1/0057/8938/4802/files/Artboard2_52206726-98d5-45a4-b521-f034ec83e7b6.png?v=1752729573&width=500"],
  ["products/nirvana-zenith-pro.png", "https://cdn.shopify.com/s/files/1/0057/8938/4802/files/Artboard_3_4b082e15-f8ef-4669-b20f-672c114e1513.png?v=1775545161&width=500"],
  ["products/airdopes-proclip.png", "https://cdn.shopify.com/s/files/1/0057/8938/4802/files/Frame_1597880869.png?v=1781769699&width=500"],
  ["products/energyshroom-pb300-pro.jpg", "https://cdn.shopify.com/s/files/1/0057/8938/4802/files/PB_300Pro_FI_Green_01_740ef79f-2650-48bf-a584-a156f7b05084.jpg?v=1725982757&width=500"],
  ["products/aavante-bar-480.png", "https://cdn.shopify.com/s/files/1/0057/8938/4802/files/Artboard1_9e5dbebe-8377-46e0-82ae-60214eccb377.png?v=1698116565&width=500"],
  ["products/chrome-ivory.png", "https://cdn.shopify.com/s/files/1/0057/8938/4802/files/MainImage_9cdd2d16-b436-44cb-bb0c-feaa9992370e.png?v=1771929968&width=500"],
  ["products/stone-350-pro-plus.png", "https://cdn.shopify.com/s/files/1/0057/8938/4802/files/01_f058b433-47a2-4434-a6a7-90f8e1f0f22f.png?v=1784285347&width=500"],
];

async function fetchOne([dest, url]) {
  const target = join(root, dest);
  await mkdir(dirname(target), { recursive: true });
  const res = await fetch(url, { headers: { "user-agent": "Mozilla/5.0 (magic-mirror asset fetch)" } });
  if (!res.ok) throw new Error(`${res.status} ${url}`);
  await writeFile(target, Buffer.from(await res.arrayBuffer()));
  return `${dest} <- ${res.headers.get("content-type")}`;
}

const failures = [];
for (let i = 0; i < ASSETS.length; i += 4) {
  const batch = ASSETS.slice(i, i + 4);
  const results = await Promise.allSettled(batch.map(fetchOne));
  for (const [j, r] of results.entries()) {
    if (r.status === "fulfilled") console.log("ok ", r.value);
    else { console.error("FAIL", batch[j][0], r.reason.message); failures.push(batch[j][0]); }
  }
}
if (failures.length) { console.error(`\n${failures.length} failed`); process.exit(1); }
console.log(`\nall ${ASSETS.length} assets downloaded`);
