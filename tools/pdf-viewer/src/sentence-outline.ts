type Box = { x: number; y: number; width: number; height: number };

/** The outlines around the lines of a text, as SVG paths. Lines under each other share one outline; a column gets its own. */
export function outlinesOf(lines: readonly Box[], pad = 0): string[] {
    const groups: Box[][] = [];
    for (const line of lines) {
        const group = groups[groups.length - 1];
        const above = group?.[group.length - 1];
        const under = above && line.y >= above.y + above.height / 2 && line.y - above.y < 4 * above.height
            && line.x < above.x + above.width && above.x < line.x + line.width;
        if (under) group.push(line);
        else groups.push([line]);
    }
    return groups.map((group) => {
        const ends = group.slice(1).map((line, at) => (group[at].y + group[at].height + line.y) / 2);
        const tops = [group[0].y - pad, ...ends];
        const bottoms = [...ends, group[group.length - 1].y + group[group.length - 1].height + pad];
        const right = group.flatMap((line, at) => [tops[at], bottoms[at]].map((y) => [line.x + line.width + pad, y]));
        const left = group.flatMap((line, at) => [tops[at], bottoms[at]].map((y) => [line.x - pad, y])).reverse();
        return `M${[...right, ...left].map((point) => point.join(' ')).join('L')}Z`;
    });
}
