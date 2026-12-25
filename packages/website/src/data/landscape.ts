/** Draws the same four ridges of forest on every build. */

const WIDTH = 1600;
const FLOOR = 700;

function random(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
}

interface Trees {
  chance: number;
  min: number;
  max: number;
}

function ridge(y: number, swell: number, seed: number, trees?: Trees): string {
  const next = random(seed);
  const [a, b, c] = [next() * 6, next() * 6, next() * 6] as const;
  const ground = (x: number) =>
    y + swell * (Math.sin(x / 310 + a) * 0.6 + Math.sin(x / 140 + b) * 0.28 + Math.sin(x / 61 + c) * 0.12);
  const at = (px: number, py: number) => `L${Math.round(px)} ${Math.round(py)}`;

  let path = `M0 ${FLOOR}V${Math.round(ground(0))}`;
  let x = 0;
  while (x < WIDTH) {
    if (!trees || next() > trees.chance) {
      x += 20;
      path += at(x, ground(x));
      continue;
    }
    const height = trees.min + next() * (trees.max - trees.min);
    const width = height * 0.36;
    const middle = x + width / 2;
    const base = ground(middle);
    const left: string[] = [];
    const right: string[] = [];
    for (let branch = 1; branch < 4; branch += 1) {
      const top = base - (height * branch) / 4;
      const reach = (width / 2) * (1 - (branch - 0.65) / 4);
      left.push(at(middle - reach * 0.45, top + height * 0.03), at(middle - reach * 0.95, top + height * 0.075));
      right.unshift(at(middle + reach * 0.95, top + height * 0.075), at(middle + reach * 0.45, top + height * 0.03));
    }
    path += at(x, base) + left.join("") + at(middle, base - height) + right.join("") + at(x + width, ground(x + width));
    x += width * (0.8 + next() * 0.5);
  }
  return `${path}L${WIDTH} ${FLOOR}Z`;
}

export const RIDGES = [
  ridge(330, 70, 3),
  ridge(420, 55, 11, { chance: 0.55, min: 22, max: 46 }),
  ridge(510, 46, 5, { chance: 0.7, min: 44, max: 86 }),
  ridge(610, 30, 21, { chance: 0.8, min: 80, max: 150 }),
];

/** Stars keep clear of the left side, where the headline is. */
export const STARS = (() => {
  const next = random(7);
  return Array.from({ length: 120 }, () => ({
    x: Math.round(next() * WIDTH),
    y: Math.round(next() * 520),
    r: next() > 0.8 ? 2 : 1.2,
    o: Math.round((0.35 + next() * 0.6) * 100) / 100,
  })).filter((star) => star.x > 960);
})();
