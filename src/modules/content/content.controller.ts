import {
  Controller,
  Get,
  Header,
  HttpStatus,
  Logger,
  Param,
  ParseUUIDPipe,
  Res,
} from '@nestjs/common';
import { ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import type { Response } from 'express';
import { requestContext } from '../../common/context/request-context.js';
import { Public } from '../auth/auth.decorators.js';
import { ContentService } from './content.service.js';
import {
  PolicyResponseDto,
  PublicContentItemResponseDto,
  PublicOfferResponseDto,
} from './dto/policy-response.dto.js';

/** Public text that changes by hand: a minute in shared caches is enough. */
const PUBLIC_CACHE = 'public, max-age=60, stale-while-revalidate=300';

@ApiTags('content')
@Public()
@Controller('content')
export class ContentController {
  private readonly logger = new Logger(ContentController.name);

  constructor(private readonly content: ContentService) {}

  @Get('policies/:slug')
  @ApiOperation({
    summary: 'A published policy',
    description: 'For example `terms` or `privacy`.',
  })
  @ApiOkResponse({ type: PolicyResponseDto })
  async policy(@Param('slug') slug: string): Promise<PolicyResponseDto> {
    const policy = await this.content.getPolicy(slug);
    return { ...policy, publishedAt: policy.publishedAt.toISOString() };
  }

  @Get('banners')
  @Header('Cache-Control', PUBLIC_CACHE)
  @ApiOperation({
    summary: 'Published banners',
    description:
      'In display order; drafts and unpublished banners never appear. Plain text. Cacheable for a minute.',
  })
  @ApiOkResponse({ type: [PublicContentItemResponseDto] })
  banners(): Promise<PublicContentItemResponseDto[]> {
    return this.content.listPublished('BANNER');
  }

  @Get('faqs')
  @Header('Cache-Control', PUBLIC_CACHE)
  @ApiOperation({
    summary: 'Published questions and answers',
    description:
      'In display order; drafts never appear. `title` is the question, `body` the answer, plain text. Cacheable for a minute.',
  })
  @ApiOkResponse({ type: [PublicContentItemResponseDto] })
  faqs(): Promise<PublicContentItemResponseDto[]> {
    return this.content.listPublished('FAQ');
  }

  @Get('offers')
  @Header('Cache-Control', PUBLIC_CACHE)
  @ApiOperation({
    summary: 'Offers on show now',
    description:
      'Published offers inside their start and end dates, whose promotion (if any) is still running and that have a picture in storage or a built-in `artwork` (a missing picture falls back to the artwork, else the offer is hidden). In display order. `imageUrl` is a path on this API. Cacheable for a minute.',
  })
  @ApiOkResponse({ type: [PublicOfferResponseDto] })
  offers(): Promise<PublicOfferResponseDto[]> {
    return this.content.listOffers();
  }

  @Get('offer-images/:fileId')
  @ApiOperation({
    summary: 'The picture of an offer',
    description:
      'Public. Only pictures attached to an offer; 404 for any other file. Immutable: a changed picture has a new id.',
  })
  @ApiOkResponse({
    description: 'JPEG or PNG bytes.',
    content: { 'image/*': { schema: { type: 'string', format: 'binary' } } },
  })
  async offerImage(
    @Param('fileId', ParseUUIDPipe) fileId: string,
    @Res() response: Response,
  ): Promise<void> {
    const { stream, contentType } = await this.content.offerImage(fileId);
    const requestId = requestContext.get()?.requestId ?? null;
    // The file can vanish between the lookup and the read: answer 404 if
    // nothing was sent yet (and not cached), otherwise cut the response.
    stream.on('error', () => {
      this.logger.warn('An offer image could not be read.');
      if (response.headersSent) {
        response.destroy();
        return;
      }
      for (const name of ['Cache-Control', 'Content-Type']) {
        response.removeHeader(name);
      }
      response.status(HttpStatus.NOT_FOUND).json({
        error: {
          code: 'NOT_FOUND',
          message: 'Image not found.',
          details: [],
          requestId,
        },
      });
    });
    response.setHeader('Cache-Control', 'public, max-age=86400, immutable');
    response.setHeader('X-Content-Type-Options', 'nosniff');
    // The web app, on another origin, shows these in an <img>.
    response.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
    response.setHeader('Content-Type', contentType);
    stream.pipe(response);
  }
}
