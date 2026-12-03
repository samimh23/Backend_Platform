import type { FastifyPluginAsyncTypebox } from '@fastify/type-provider-typebox';
import {
  BranchParams,
  CategoryView,
  CreateCategoryBody,
  CreateProductBody,
  HappyHourBody,
  HappyHourView,
  IdParams,
  MenuView,
  OkResult,
  ProductView,
  UpdateCategoryBody,
  UpdateHappyHourBody,
  UpdateProductBody,
} from './catalog.schema.js';
import { MAX_IMAGE_BYTES } from './catalog.service.js';

/** Product photos, public (no login): POS devices and browsers cache them forever. */
export const imageRoutes: FastifyPluginAsyncTypebox = async (app) => {
  app.get('/v1/images/:id', { schema: { params: IdParams } }, async (req, reply) => {
    const image = await app.services.catalog.image(req.params.id);
    return reply.header('cache-control', 'public, max-age=31536000, immutable').type(image.contentType).send(image.data);
  });
};

/** Owner app: menu of a branch. All routes need "Authorization: Bearer <accessToken>". */
export const catalogRoutes: FastifyPluginAsyncTypebox = async (app) => {
  app.addHook('preHandler', app.requireOwner);
  const catalog = app.services.catalog;

  app.get('/v1/owner/branches/:branchId/menu', { schema: { params: BranchParams, response: { 200: MenuView } } }, (req) =>
    catalog.getMenu(req.owner, req.params.branchId),
  );

  // Categories
  app.post(
    '/v1/owner/branches/:branchId/categories',
    { schema: { params: BranchParams, body: CreateCategoryBody, response: { 200: CategoryView } } },
    (req) => catalog.createCategory(req.owner, req.params.branchId, req.body),
  );
  app.patch(
    '/v1/owner/categories/:id',
    { schema: { params: IdParams, body: UpdateCategoryBody, response: { 200: CategoryView } } },
    (req) => catalog.updateCategory(req.owner, req.params.id, req.body),
  );
  app.delete('/v1/owner/categories/:id', { schema: { params: IdParams, response: { 200: OkResult } } }, async (req) => {
    await catalog.deleteCategory(req.owner, req.params.id);
    return { ok: true as const };
  });

  // Products
  app.post(
    '/v1/owner/branches/:branchId/products',
    { schema: { params: BranchParams, body: CreateProductBody, response: { 200: ProductView } } },
    (req) => catalog.createProduct(req.owner, req.params.branchId, req.body),
  );
  app.patch(
    '/v1/owner/products/:id',
    { schema: { params: IdParams, body: UpdateProductBody, response: { 200: ProductView } } },
    (req) => catalog.updateProduct(req.owner, req.params.id, req.body),
  );
  app.delete('/v1/owner/products/:id', { schema: { params: IdParams, response: { 200: OkResult } } }, async (req) => {
    await catalog.deleteProduct(req.owner, req.params.id);
    return { ok: true as const };
  });

  // Photo: the raw file as the body (Content-Type image/jpeg, image/png or image/webp).
  app.addContentTypeParser(['image/jpeg', 'image/png', 'image/webp'], { parseAs: 'buffer', bodyLimit: MAX_IMAGE_BYTES + 1 }, (_req, body, done) =>
    done(null, body),
  );
  app.put(
    '/v1/owner/products/:id/image',
    { schema: { params: IdParams, response: { 200: ProductView } }, bodyLimit: MAX_IMAGE_BYTES + 1 },
    (req) => catalog.setProductImage(req.owner, req.params.id, req.body as Buffer),
  );
  app.delete('/v1/owner/products/:id/image', { schema: { params: IdParams, response: { 200: ProductView } } }, (req) =>
    catalog.removeProductImage(req.owner, req.params.id),
  );

  // Happy hours
  app.post(
    '/v1/owner/branches/:branchId/happy-hours',
    { schema: { params: BranchParams, body: HappyHourBody, response: { 200: HappyHourView } } },
    (req) => catalog.createHappyHour(req.owner, req.params.branchId, req.body),
  );
  app.patch(
    '/v1/owner/happy-hours/:id',
    { schema: { params: IdParams, body: UpdateHappyHourBody, response: { 200: HappyHourView } } },
    (req) => catalog.updateHappyHour(req.owner, req.params.id, req.body),
  );
  app.delete('/v1/owner/happy-hours/:id', { schema: { params: IdParams, response: { 200: OkResult } } }, async (req) => {
    await catalog.deleteHappyHour(req.owner, req.params.id);
    return { ok: true as const };
  });
};
