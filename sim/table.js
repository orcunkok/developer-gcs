// The sim's live table: one row per vehicle at the bottom of the terminal, redrawn in place. Anything else written to
// the terminal (Vite, sim events, PX4 messages) goes above it: the table is erased, the text written, the table redrawn.
// Not a terminal (piped, CI): each draw is printed plainly instead.
const COLUMNS = [
    // [header, width, cell(row)]; numbers right-aligned
    ['VEHICLE', -10, (r) => r.label],
    ['STATE', -9, (r) => (r.t === undefined ? 'no PX4' : r.armed ? 'ARMED' : 'disarmed')],
    ['TIME s', 9, (r) => r.t?.toFixed(1)],
    ['RATE', 6, (r) => r.rate?.toFixed(2)],
    ['X m', 8, (r) => r.x?.toFixed(2)], // local NEU, as the GCS: x north, y east, z up
    ['Y m', 8, (r) => r.y?.toFixed(2)],
    ['Z m', 8, (r) => r.z?.toFixed(2)],
    ['SPEED m/s', 10, (r) => r.speed?.toFixed(2)],
    ['LATE', 6, (r) => r.late],
]
const DIM = (s) => `\x1b[2m${s}\x1b[0m`
const GREEN = (s) => `\x1b[32m${s}\x1b[0m`
const RED = (s) => `\x1b[31m${s}\x1b[0m`
// coloured cells: [column, colour(row) or undefined]
const COLOURS = [
    ['STATE', (r) => (r.t === undefined ? DIM : r.armed ? GREEN : undefined)],
    ['LATE', (r) => (r.late > 0 ? RED : undefined)],
]

const cell = (text, width) => {
    const s = String(text ?? '-')
    return width < 0 ? s.padEnd(-width) : s.padStart(width)
}
const join = (cells) => cells.map((s, i) => cell(s, COLUMNS[i][1])).join(' ')
// where each column sits in a line: [start, end]
const SPANS = Object.fromEntries(
    COLUMNS.map(([h], i) => {
        const start = COLUMNS.slice(0, i).reduce((at, [, w]) => at + Math.abs(w) + 1, 0)
        return [h, [start, start + Math.abs(COLUMNS[i][1])]]
    }),
)
// colours the row's cells; from the right, so earlier spans stay put
function colour(line, r) {
    for (const [h, pick] of [...COLOURS].reverse()) {
        const paint = pick(r)
        const [a, b] = SPANS[h]
        if (paint && a < line.length) line = line.slice(0, a) + paint(line.slice(a, b)) + line.slice(b)
    }
    return line
}

export function liveTable() {
    const out = process.stdout
    const write = out.write.bind(out)
    if (!out.isTTY) return { draw: (rows) => write(lines(rows, Infinity).join('\n') + '\n'), typed() {}, close() {} }

    let shown = 0 // table lines on screen, ending where the cursor is
    let atLineStart = true // the last text ended its line, so the table can follow it
    let rows = []

    function lines(rows, width) {
        const head = DIM(join(COLUMNS.map(([h]) => h)).slice(0, width))
        return [
            head,
            ...rows.map((r) => {
                return colour(join(COLUMNS.map(([, , f]) => f(r))).slice(0, width), r) // cut, not wrapped: a wrapped line breaks the redraw
            }),
        ]
    }
    function erase() {
        if (shown) write(`\x1b[${shown}F\x1b[J`) // up to the table's first line, clear to the end
        shown = 0
    }
    function paint() {
        if (!rows.length || !atLineStart) return
        const table = lines(rows, (out.columns || 120) - 1)
        write(table.join('\n') + '\n')
        shown = table.length
    }
    // everything else written to the terminal lands above the table
    out.write = (chunk, ...rest) => {
        erase()
        const ok = write(chunk, ...rest)
        const text = String(chunk)
        if (text) atLineStart = text.endsWith('\n')
        paint()
        return ok
    }

    return {
        draw(next) {
            rows = next
            erase()
            paint()
        },
        typed: () => shown && shown++, // Enter on a typed command moved the cursor one line below the table
        close() {
            erase()
            out.write = write
        },
    }
}
