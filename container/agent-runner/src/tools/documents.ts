import fs from 'fs';
import os from 'os';
import path from 'path';
import { execSync } from 'child_process';
import { registry } from '../tool-registry.js';
import { cleanFilePath } from '../ipc-helpers.js';

/** Resolve a user-supplied path: absolute stays absolute, relative is cwd-based. */
function resolveOut(p: string): string {
    return p.startsWith('~') ? path.join(os.homedir(), p.slice(1)) : path.resolve(process.cwd(), p);
}

function sh(cmd: string, timeout = 60000): { ok: boolean; out: string } {
    try {
        const out = execSync(cmd, { cwd: process.cwd(), timeout, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'] });
        return { ok: true, out: String(out || '') };
    } catch (e: any) {
        return { ok: false, out: String(e?.stderr || e?.message || e) };
    }
}

function has(bin: string): boolean {
    return sh(`command -v ${bin} >/dev/null 2>&1`, 5000).ok;
}

/** Markdown -> PDF: pandoc + a LaTeX engine (both installed here). md2pdf is
 *  NOT installed on this host, but stay compatible in case a container has it. */
function mdToPdf(mdPath: string, pdfPath: string): { ok: boolean; out: string } {
    if (has('pandoc')) {
        const engine = has('xelatex') ? 'xelatex' : has('pdflatex') ? 'pdflatex' : '';
        const engineArg = engine ? `--pdf-engine=${engine}` : '';
        const r = sh(`pandoc "${mdPath}" -o "${pdfPath}" ${engineArg} -V geometry:margin=1in --standalone`, 120000);
        if (r.ok && fs.existsSync(pdfPath)) return r;
        // Table-heavy or unicode markdown can upset the LaTeX path; retry with
        // the plain HTML engine if one exists, then md2pdf.
        const r2 = has('wkhtmltopdf') ? sh(`pandoc "${mdPath}" -o "${pdfPath}" --pdf-engine=wkhtmltopdf`, 120000) : { ok: false, out: '' };
        if (r2.ok && fs.existsSync(pdfPath)) return r2;
        if (has('md2pdf') && sh(`md2pdf "${mdPath}" "${pdfPath}"`, 120000).ok && fs.existsSync(pdfPath)) {
            return { ok: true, out: '' };
        }
        return r;
    }
    if (has('md2pdf') && sh(`md2pdf "${mdPath}" "${pdfPath}"`, 120000).ok && fs.existsSync(pdfPath)) {
        return { ok: true, out: '' };
    }
    return { ok: false, out: 'no markdown->pdf engine available (need pandoc+latex or md2pdf)' };
}

const PY_HELPERS = {
    csvToXlsx: `
import csv, sys
from openpyxl import Workbook
src, dst = sys.argv[1], sys.argv[2]
wb = Workbook(); ws = wb.active
with open(src, newline='', encoding='utf-8-sig') as f:
    for row in csv.reader(f):
        ws.append(row)
wb.save(dst)
print('ok')
`,
    xlsxToCsv: `
import csv, sys
from openpyxl import load_workbook
src, dst = sys.argv[1], sys.argv[2]
wb = load_workbook(src, data_only=True); ws = wb.active
with open(dst, 'w', newline='', encoding='utf-8') as f:
    w = csv.writer(f)
    for row in ws.iter_rows(values_only=True):
        w.writerow(['' if v is None else v for v in row])
print('ok')
`,
};

function runPy(snippet: string, args: string[]): { ok: boolean; out: string } {
    const tmp = path.join(os.tmpdir(), `warden-py-${process.pid}-${Date.now()}.py`);
    try {
        fs.writeFileSync(tmp, snippet);
        return sh(`python3 "${tmp}" ${args.map((a) => `"${a}"`).join(' ')}`, 120000);
    } finally {
        try { fs.unlinkSync(tmp); } catch { /* */ }
    }
}

registry.register({
    name: 'create_docx',
    description: 'Create a Word (.docx) document from markdown content. Pass an absolute path for filename. Supports headings, tables, lists, bold, italic. Use this whenever someone asks for a Word document.',
    schema: {
        type: 'object',
        properties: {
            filename: { type: 'string', description: 'Output path or filename (absolute paths honoured, e.g. "/tmp/x/proposal.docx")' },
            content: { type: 'string', description: 'Markdown content for the document.' },
        },
        required: ['filename', 'content'],
    },
    handler: async (args, _context) => {
        const filename = String(args.filename || 'document.docx');
        const content = String(args.content || '');
        const docxPath = resolveOut(/\.docx?$/i.test(filename) ? filename : `${filename}.docx`);
        const mdPath = `${docxPath}.md`;
        try { fs.mkdirSync(path.dirname(docxPath), { recursive: true }); } catch { /* */ }
        fs.writeFileSync(mdPath, content);
        try {
            const r = sh(`pandoc "${mdPath}" -o "${docxPath}" --from markdown`, 120000);
            try { fs.unlinkSync(mdPath); } catch { /* */ }
            if (r.ok && fs.existsSync(docxPath) && fs.statSync(docxPath).size > 0) {
                return `Word document created: ${docxPath} (${Math.round(fs.statSync(docxPath).size / 1024)} KB)`;
            }
            return `Error creating docx: ${r.out.slice(0, 300)}`;
        } catch (e: any) {
            try { fs.unlinkSync(mdPath); } catch { /* */ }
            return `Error creating docx: ${e?.message || e}`;
        }
    },
    toolset: 'documents',
    tier: 'public',
});

registry.register({
    name: 'generate_pdf',
    description: 'Generate a styled PDF document from markdown content. Pass an absolute path for filename to control where it lands. Supports headings, tables, lists, code blocks, bold, italic, checkboxes, blockquotes.',
    schema: {
        type: 'object',
        properties: {
            filename: { type: 'string', description: 'Output path or filename (absolute paths honoured, e.g. "/tmp/x/report.pdf")' },
            content: { type: 'string', description: 'Markdown content for the PDF.' },
        },
        required: ['filename', 'content'],
    },
    handler: async (args, _context) => {
        const filename = String(args.filename || 'document.pdf');
        const content = String(args.content || '');
        const pdfPath = resolveOut(filename.endsWith('.pdf') ? filename : `${filename}.pdf`);
        const mdPath = `${pdfPath}.md`;
        try { fs.mkdirSync(path.dirname(pdfPath), { recursive: true }); } catch { /* */ }
        fs.writeFileSync(mdPath, content);
        try {
            const r = mdToPdf(mdPath, pdfPath);
            try { fs.unlinkSync(mdPath); } catch { /* */ }
            if (r.ok && fs.existsSync(pdfPath)) {
                return `PDF created: ${pdfPath} (${Math.round(fs.statSync(pdfPath).size / 1024)} KB)`;
            }
            return `Error generating PDF: ${r.out.slice(0, 300)}`;
        } catch (e: any) {
            try { fs.unlinkSync(mdPath); } catch { /* */ }
            return `Error generating PDF: ${e?.message || e}`;
        }
    },
    toolset: 'documents',
    tier: 'public',
});

registry.register({
    name: 'convert_file',
    description: 'Convert a file between formats. Supports docx/md<->pdf, docx<->md, csv<->xlsx, and anything LibreOffice handles if installed. Pass output to choose the destination path. Use this instead of writing conversion scripts.',
    schema: {
        type: 'object',
        properties: {
            input: { type: 'string', description: 'Path to input file' },
            format: { type: 'string', description: 'Target format: pdf, docx, xlsx, csv, md, html, txt, odt, ods, odp' },
            output: { type: 'string', description: 'Optional output path. Defaults to the input file with the new extension, next to the input.' },
        },
        required: ['input', 'format'],
    },
    handler: async (args, _context) => {
        const input = String(args.input || '');
        const format = String(args.format || '').replace(/^\./, '').toLowerCase();
        if (!input || !format) return 'Error: input and format are required';

        const inputPath = resolveOut(cleanFilePath(input));
        if (!fs.existsSync(inputPath)) return `Error: file not found: ${inputPath}`;

        const ext = path.extname(inputPath).toLowerCase().replace(/^\./, '');
        const outPath = args.output
            ? resolveOut(String(args.output))
            : path.join(path.dirname(inputPath), `${path.basename(inputPath, path.extname(inputPath))}.${format}`);

        try { fs.mkdirSync(path.dirname(outPath), { recursive: true }); } catch { /* */ }

        const pairs = `${ext}->${format}`;
        let r: { ok: boolean; out: string } = { ok: false, out: '' };

        switch (pairs) {
            case 'docx->pdf':
            case 'doc->pdf':
            case 'md->pdf':
                if (ext === 'md') r = mdToPdf(inputPath, outPath);
                else {
                    // docx -> md (pandoc) -> pdf; more reliable than docx->pdf
                    // directly when the document has tables or unicode.
                    const tmpMd = `${outPath}.src.md`;
                    const p = sh(`pandoc "${inputPath}" -o "${tmpMd}" --extract-media="${path.dirname(tmpMd)}"`, 120000);
                    r = p.ok ? mdToPdf(tmpMd, outPath) : p;
                    try { fs.unlinkSync(tmpMd); } catch { /* */ }
                }
                break;
            case 'docx->md':
            case 'doc->md':
                r = sh(`pandoc "${inputPath}" -o "${outPath}"`, 120000);
                break;
            case 'md->docx':
            case 'md->doc':
                r = sh(`pandoc "${inputPath}" -o "${outPath}"`, 120000);
                break;
            case 'csv->xlsx':
                r = runPy(PY_HELPERS.csvToXlsx, [inputPath, outPath]);
                break;
            case 'xlsx->csv':
                r = runPy(PY_HELPERS.xlsxToCsv, [inputPath, outPath]);
                break;
            case 'docx->txt':
            case 'doc->txt':
            case 'pdf->txt':
                if (has('pdftotext') && ext === 'pdf') {
                    r = sh(`pdftotext "${inputPath}" "${outPath}"`, 60000);
                } else {
                    r = sh(`pandoc "${inputPath}" -t plain -o "${outPath}"`, 120000);
                }
                break;
            default:
                if (has('libreoffice')) {
                    r = sh(`libreoffice --headless --convert-to ${format} "${inputPath}" --outdir "${path.dirname(outPath)}"`, 120000);
                    // LibreOffice names the output itself; move it into place.
                    const loPath = path.join(path.dirname(outPath), `${path.basename(inputPath, path.extname(inputPath))}.${format}`);
                    if (r.ok && fs.existsSync(loPath) && loPath !== outPath) {
                        try { fs.renameSync(loPath, outPath); } catch { /* */ }
                    }
                } else {
                    return `Error: unsupported conversion ${pairs} (LibreOffice not installed)`;
                }
        }

        if (r.ok && fs.existsSync(outPath) && fs.statSync(outPath).size > 0) {
            return `Converted: ${outPath} (${Math.round(fs.statSync(outPath).size / 1024)} KB)`;
        }
        return `Error converting ${pairs}: ${(r.out || 'output file was not created').slice(0, 300)}`;
    },
    toolset: 'documents',
    tier: 'public',
});
