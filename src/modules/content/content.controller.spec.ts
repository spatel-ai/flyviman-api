import { PassThrough } from 'node:stream';
import type { Response } from 'express';
import { describe, expect, it, vi } from 'vitest';
import { ContentController } from './content.controller.js';
import type { ContentService } from './content.service.js';

/** A picture that disappears between the lookup and the read. */
function serve(headersSent: boolean) {
  const stream = new PassThrough();
  const content = {
    offerImage: vi
      .fn()
      .mockResolvedValue({ stream, contentType: 'image/jpeg' }),
  } as unknown as ContentService;
  const response = Object.assign(new PassThrough(), {
    headersSent,
    setHeader: vi.fn(),
    removeHeader: vi.fn(),
    status: vi.fn().mockReturnThis(),
    json: vi.fn(),
  });
  const destroy = vi.spyOn(response, 'destroy');
  return {
    stream,
    response,
    destroy,
    controller: new ContentController(content),
  };
}

const FILE_ID = '11111111-1111-4111-8111-111111111111';

describe('ContentController.offerImage', () => {
  it('answers 404, not cached, when the file cannot be read before anything is sent', async () => {
    const { stream, response, controller } = serve(false);
    await controller.offerImage(FILE_ID, response as unknown as Response);
    expect(() => stream.emit('error', new Error('ENOENT'))).not.toThrow();
    expect(response.removeHeader).toHaveBeenCalledWith('Cache-Control');
    expect(response.status).toHaveBeenCalledWith(404);
    expect(response.json).toHaveBeenCalledWith({
      error: expect.objectContaining({ code: 'NOT_FOUND' }),
    });
  });

  it('cuts the response when the read fails part way', async () => {
    const { stream, response, destroy, controller } = serve(true);
    await controller.offerImage(FILE_ID, response as unknown as Response);
    expect(() => stream.emit('error', new Error('EIO'))).not.toThrow();
    expect(destroy).toHaveBeenCalled();
    expect(response.status).not.toHaveBeenCalled();
  });
});
