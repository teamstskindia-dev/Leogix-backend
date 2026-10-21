import { deflateRawSync } from 'node:zlib';
import { BadRequestException } from '@nestjs/common';
import { extractText, readZip } from './extract-text.js';
import { AttachmentsService } from './attachments.service.js';

/** Builds a small zip (deflated entries) the way Office writes .docx/.xlsx/.pptx files. */
function makeZip(files: Record<string, string>): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const [name, text] of Object.entries(files)) {
    const nameBuf = Buffer.from(name);
    const data = deflateRawSync(Buffer.from(text));
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(text.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(8, 10);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(text.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(offset, 42);
    locals.push(local, nameBuf, data);
    centrals.push(central, nameBuf);
    offset += 30 + nameBuf.length + data.length;
  }
  const dir = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(Object.keys(files).length, 8);
  end.writeUInt16LE(Object.keys(files).length, 10);
  end.writeUInt32LE(dir.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, dir, end]);
}

describe('extractText', () => {
  it('reads plain text and code files as UTF-8', () => {
    expect(extractText(Buffer.from('﻿name,age\nAmit,30'), 'csv')).toBe('name,age\nAmit,30');
  });

  it('rejects binary data disguised as text', () => {
    expect(() => extractText(Buffer.from([0x61, 0x00, 0x62]), 'txt')).toThrow();
  });

  it('reads a Word document: paragraphs, tabs and entities', () => {
    const zip = makeZip({
      'word/document.xml':
        '<w:document><w:body><w:p><w:r><w:t>Hello &amp; welcome</w:t></w:r></w:p><w:p><w:r><w:t>Line</w:t><w:tab/><w:t>two</w:t></w:r></w:p></w:body></w:document>',
    });
    expect(extractText(zip, 'docx')).toBe('Hello & welcome\nLine\ttwo');
  });

  it('reads an Excel workbook as CSV per sheet, with shared and inline strings', () => {
    const zip = makeZip({
      'xl/workbook.xml': '<workbook><sheets><sheet name="Sales" sheetId="1"/></sheets></workbook>',
      'xl/sharedStrings.xml': '<sst><si><t>Item</t></si><si><t>Price, INR</t></si><si><t>Tea</t></si></sst>',
      'xl/worksheets/sheet1.xml':
        '<worksheet><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c></row><row r="2"><c r="A2" t="s"><v>2</v></c><c r="B2"><v>20</v></c></row></sheetData></worksheet>',
    });
    expect(extractText(zip, 'xlsx')).toBe('Sheet "Sales" (CSV):\nItem,"Price, INR"\nTea,20');
  });

  it('reads PowerPoint slides in order', () => {
    const zip = makeZip({
      'ppt/slides/slide10.xml': '<p:sld><a:p><a:r><a:t>Ten</a:t></a:r></a:p></p:sld>',
      'ppt/slides/slide2.xml': '<p:sld><a:p><a:r><a:t>Two</a:t></a:r></a:p></p:sld>',
    });
    expect(extractText(zip, 'pptx')).toBe('Slide 1:\nTwo\n\nSlide 2:\nTen');
  });

  it('rejects a file that is not a zip', () => {
    expect(() => readZip(Buffer.from('not a zip at all, just text padding....'))).toThrow();
  });
});

describe('AttachmentsService', () => {
  const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

  function makeService() {
    const prisma = { attachment: { create: vi.fn(async ({ data }: any) => data), findMany: vi.fn(), updateMany: vi.fn() } };
    const storage = { isConfigured: () => true, put: vi.fn().mockResolvedValue(undefined), get: vi.fn().mockResolvedValue(PNG) };
    return { service: new AttachmentsService(prisma as any, storage as any), prisma, storage };
  }

  it('stores an image under the user folder and returns its public fields', async () => {
    const { service, storage } = makeService();
    const res = await service.create('u1', { originalname: 'cat.png', mimetype: 'image/png', size: PNG.length, buffer: PNG });
    expect(res).toMatchObject({ name: 'cat.png', kind: 'image', mimeType: 'image/png' });
    expect(storage.put.mock.calls[0][0]).toMatch(/^u1\/[0-9a-f-]+\.png$/);
  });

  it('rejects a renamed file whose bytes are not an image', async () => {
    const { service } = makeService();
    const fake = { originalname: 'x.png', mimetype: 'image/png', size: 3, buffer: Buffer.from('abc') };
    await expect(service.create('u1', fake)).rejects.toBeInstanceOf(BadRequestException);
  });

  it('explains old Office formats and unsupported types', async () => {
    const { service } = makeService();
    const doc = { originalname: 'old.doc', mimetype: 'application/msword', size: 3, buffer: Buffer.from('abc') };
    await expect(service.create('u1', doc)).rejects.toThrow(/\.docx/);
    const exe = { originalname: 'a.exe', mimetype: 'application/octet-stream', size: 3, buffer: Buffer.from('abc') };
    await expect(service.create('u1', exe)).rejects.toBeInstanceOf(BadRequestException);
  });

  it("refuses ids that aren't the user's", async () => {
    const { service, prisma } = makeService();
    prisma.attachment.findMany.mockResolvedValue([]);
    await expect(service.findOwned('u1', ['a'])).rejects.toBeInstanceOf(BadRequestException);
  });

  it('sends images of the latest turns as image parts; older ones by name; documents as text', async () => {
    const { service } = makeService();
    const file = (id: string, kind: string, extra: object = {}) =>
      [id, { id, kind, name: `${id}.${kind === 'image' ? 'png' : 'txt'}`, mimeType: kind === 'image' ? 'image/png' : 'text/plain', size: 10, storagePath: id, ...extra }] as const;
    const files = new Map<string, any>([file('img1', 'image'), file('img2', 'image'), file('img3', 'image'), file('doc', 'document', { extractedText: 'DOC BODY' })]);
    const turns = [
      { role: 'user' as const, content: 'first', attachmentIds: ['img1'] },
      { role: 'assistant' as const, content: 'ok' },
      { role: 'user' as const, content: 'second', attachmentIds: ['img2'] },
      { role: 'assistant' as const, content: 'ok' },
      { role: 'user' as const, content: '', attachmentIds: ['img3', 'doc'] },
    ];

    const input = await service.buildModelInput(turns, files);

    expect(input.requiresVision).toBe(true);
    expect(input.messages[0].content).toContain('Image "img1.png" was attached earlier');
    const second = input.messages[2].content as any[];
    expect(second[1]).toMatchObject({ type: 'image_url', image_url: { url: expect.stringMatching(/^data:image\/png;base64,/) } });
    const last = input.messages[4].content as any[];
    expect(last[0].text).toContain('Please look at the attached file');
    expect(last[0].text).toContain('<attached_file name="doc.txt">\nDOC BODY');
    expect(last).toHaveLength(2);
    expect(input.routerMessages[4].content).toContain('[image: img3.png]');
  });
});
