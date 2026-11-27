import fs from 'fs';
import path from 'path';
import sharp from 'sharp';

interface OptimizationTarget {
  input: string;
  output: string;
  maxWidth: number;
  quality: number;
}

const TARGETS: OptimizationTarget[] = [
  {
    input: 'public/konichiwalaptopbackground.png',
    output: 'public/konichiwalaptopbackground.webp',
    maxWidth: 1920,
    quality: 82,
  },
  {
    input: 'public/konichiwamobilebg.png',
    output: 'public/konichiwamobilebg.webp',
    maxWidth: 960,
    quality: 80,
  },
  {
    input: 'public/products/derma-laser-retinol.png',
    output: 'public/products/derma-laser-retinol.webp',
    maxWidth: 900,
    quality: 82,
  },
  {
    input: 'public/products/keana-rice-mask.png',
    output: 'public/products/keana-rice-mask.webp',
    maxWidth: 900,
    quality: 82,
  },
  {
    input: 'public/products/lululun-clear.jpg',
    output: 'public/products/lululun-clear.webp',
    maxWidth: 900,
    quality: 82,
  },
];

async function optimizeImages() {
  const rootDir = process.cwd();
  let converted = 0;

  for (const target of TARGETS) {
    const inputPath = path.join(rootDir, target.input);
    const outputPath = path.join(rootDir, target.output);

    if (!fs.existsSync(inputPath)) continue;

    // Skip if WebP already exists and is newer than the source file
    if (fs.existsSync(outputPath)) {
      const inStat = fs.statSync(inputPath);
      const outStat = fs.statSync(outputPath);
      if (outStat.mtimeMs >= inStat.mtimeMs && outStat.size > 0) {
        continue;
      }
    }

    await sharp(inputPath)
      .resize({ width: target.maxWidth, withoutEnlargement: true })
      .webp({ quality: target.quality, effort: 5 })
      .toFile(outputPath);

    const beforeKb = Math.round(fs.statSync(inputPath).size / 1024);
    const afterKb = Math.round(fs.statSync(outputPath).size / 1024);
    console.log(`[Image Optimizer] ${target.input} (${beforeKb}KB) -> ${target.output} (${afterKb}KB)`);
    converted++;
  }

  if (converted === 0) {
    console.log('[Image Optimizer] All WebP assets are already up to date.');
  }
}

optimizeImages().catch((err) => {
  console.error('[Image Optimizer Warning]:', err);
});
