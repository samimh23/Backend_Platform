import { AppError } from '../../shared/errors.js';
import { newId } from '../../shared/ids.js';
import type { OwnerContext } from '../auth/auth.service.js';
import type { CatalogRepo, CategoryRecord, HappyHourRecord, ImageRecord, ProductRecord } from './catalog.repo.js';
import type {
  CategoryView,
  CreateCategoryBody,
  CreateProductBody,
  HappyHourBody,
  HappyHourView,
  MenuView,
  ModifierGroupInput,
  ModifierGroupView,
  ProductView,
  UpdateCategoryBody,
  UpdateHappyHourBody,
  UpdateProductBody,
} from './catalog.schema.js';

export const CatalogErrors = {
  branchNotFound: () => new AppError('BRANCH_NOT_FOUND', 'Branch not found', 404),
  categoryNotFound: () => new AppError('CATEGORY_NOT_FOUND', 'Category not found', 404),
  productNotFound: () => new AppError('PRODUCT_NOT_FOUND', 'Product not found', 404),
  categoryNotEmpty: (n: number) =>
    new AppError('CATEGORY_NOT_EMPTY', `This category still has ${n} product(s). Move or delete them first.`, 409),
  invalidModifiers: (message: string) => new AppError('INVALID_MODIFIERS', message, 400),
  happyHourNotFound: () => new AppError('HAPPY_HOUR_NOT_FOUND', 'Happy hour not found', 404),
  invalidHours: () => new AppError('INVALID_HOURS', 'The end time must be after the start time', 400),
  imageNotFound: () => new AppError('IMAGE_NOT_FOUND', 'Image not found', 404),
  invalidImage: () => new AppError('INVALID_IMAGE', 'Send a JPEG, PNG or WebP photo of 1 MB at most', 400),
};

/** Largest photo accepted (the web app resizes before upload, so real ones are ~50 KB). */
export const MAX_IMAGE_BYTES = 1_000_000;

/** The real type from the file's first bytes (the Content-Type header can lie). */
export function imageType(data: Buffer): string | null {
  if (data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return 'image/jpeg';
  if (data.length >= 8 && data.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (data.length >= 12 && data.toString('latin1', 0, 4) === 'RIFF' && data.toString('latin1', 8, 12) === 'WEBP') return 'image/webp';
  return null;
}

/**
 * Menu management for the owner app (owner and manager roles).
 * Every change sets updated_at = now so POS devices pick it up on their next pull.
 */
export class CatalogService {
  constructor(
    private readonly repo: CatalogRepo,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async getMenu(owner: OwnerContext, branchId: string): Promise<MenuView> {
    await this.assertBranch(owner, branchId);
    const [cats, prods, hours] = await Promise.all([
      this.repo.listCategories(branchId),
      this.repo.listProducts(branchId),
      this.repo.listHappyHours(branchId),
    ]);
    return { categories: cats.map(categoryView), products: prods.map(productView), happyHours: hours.map(happyHourView) };
  }

  // ── Categories ──────────────────────────────────────────

  async createCategory(owner: OwnerContext, branchId: string, body: CreateCategoryBody): Promise<CategoryView> {
    await this.assertBranch(owner, branchId);
    const record: CategoryRecord = {
      id: newId(),
      branchId,
      name: body.name.trim(),
      color: body.color ?? null,
      sortOrder: body.sortOrder ?? (await this.repo.listCategories(branchId)).length,
    };
    await this.repo.insertCategory(record, this.now());
    return categoryView(record);
  }

  async updateCategory(owner: OwnerContext, id: string, body: UpdateCategoryBody): Promise<CategoryView> {
    await this.ownedCategory(owner, id);
    const updated = await this.repo.updateCategory(id, { ...body, ...(body.name && { name: body.name.trim() }) }, this.now());
    if (!updated) throw CatalogErrors.categoryNotFound();
    return categoryView(updated);
  }

  /** Refused while products remain, so nothing disappears from the POS by accident. */
  async deleteCategory(owner: OwnerContext, id: string): Promise<void> {
    await this.ownedCategory(owner, id);
    const n = await this.repo.countProducts(id);
    if (n > 0) throw CatalogErrors.categoryNotEmpty(n);
    await this.repo.softDeleteCategory(id, this.now());
  }

  // ── Products ────────────────────────────────────────────

  async createProduct(owner: OwnerContext, branchId: string, body: CreateProductBody): Promise<ProductView> {
    await this.assertBranch(owner, branchId);
    await this.categoryInBranch(owner, body.categoryId, branchId);
    const record: ProductRecord = {
      id: newId(),
      branchId,
      categoryId: body.categoryId,
      name: body.name.trim(),
      price: body.price,
      vatRateBp: body.vatRateBp ?? 1900,
      station: body.station ?? 'none',
      modifierGroups: normalizeModifierGroups(body.modifierGroups ?? []),
      available: body.available ?? true,
      sortOrder: body.sortOrder ?? 0,
      imageId: null,
    };
    await this.repo.insertProduct(record, this.now());
    return productView(record);
  }

  async updateProduct(owner: OwnerContext, id: string, body: UpdateProductBody): Promise<ProductView> {
    const product = await this.ownedProduct(owner, id);
    if (body.categoryId) await this.categoryInBranch(owner, body.categoryId, product.branchId);

    const { modifierGroups, name, ...rest } = body;
    const updated = await this.repo.updateProduct(
      id,
      {
        ...rest,
        ...(name !== undefined && { name: name.trim() }),
        ...(modifierGroups !== undefined && { modifierGroups: normalizeModifierGroups(modifierGroups) }),
      },
      this.now(),
    );
    if (!updated) throw CatalogErrors.productNotFound();
    return productView(updated);
  }

  async deleteProduct(owner: OwnerContext, id: string): Promise<void> {
    await this.ownedProduct(owner, id);
    await this.repo.softDeleteProduct(id, this.now());
  }

  // ── Photos ──────────────────────────────────────────────

  /** A new photo replaces the old one (deleted). The POS downloads it on its next pull. */
  async setProductImage(owner: OwnerContext, productId: string, data: Buffer): Promise<ProductView> {
    const product = await this.ownedProduct(owner, productId);
    const contentType = Buffer.isBuffer(data) ? imageType(data) : null;
    if (!contentType || data.length > MAX_IMAGE_BYTES) throw CatalogErrors.invalidImage();
    const image: ImageRecord = { id: newId(), tenantId: owner.tenantId, contentType, data };
    await this.repo.insertImage(image);
    const updated = await this.repo.updateProduct(productId, { imageId: image.id }, this.now());
    if (!updated) throw CatalogErrors.productNotFound();
    if (product.imageId) await this.repo.deleteImage(product.imageId);
    return productView(updated);
  }

  async removeProductImage(owner: OwnerContext, productId: string): Promise<ProductView> {
    const product = await this.ownedProduct(owner, productId);
    const updated = await this.repo.updateProduct(productId, { imageId: null }, this.now());
    if (!updated) throw CatalogErrors.productNotFound();
    if (product.imageId) await this.repo.deleteImage(product.imageId);
    return productView(updated);
  }

  /** Public: photo ids are random and never reused, and a menu photo is not a secret. */
  async image(id: string): Promise<ImageRecord> {
    const image = await this.repo.findImage(id);
    if (!image) throw CatalogErrors.imageNotFound();
    return image;
  }

  // ── Happy hours ─────────────────────────────────────────

  async createHappyHour(owner: OwnerContext, branchId: string, body: HappyHourBody): Promise<HappyHourView> {
    await this.assertBranch(owner, branchId);
    const record: HappyHourRecord = { id: newId(), branchId, ...(await this.happyHourFields(owner, branchId, body)), active: body.active ?? true };
    await this.repo.insertHappyHour(record, this.now());
    return happyHourView(record);
  }

  async updateHappyHour(owner: OwnerContext, id: string, body: UpdateHappyHourBody): Promise<HappyHourView> {
    const current = await this.ownedHappyHour(owner, id);
    const merged = { ...current, ...body };
    const fields = await this.happyHourFields(owner, current.branchId, merged);
    const updated = await this.repo.updateHappyHour(id, { ...fields, active: merged.active }, this.now());
    if (!updated) throw CatalogErrors.happyHourNotFound();
    return happyHourView(updated);
  }

  async deleteHappyHour(owner: OwnerContext, id: string): Promise<void> {
    await this.ownedHappyHour(owner, id);
    await this.repo.softDeleteHappyHour(id, this.now());
  }

  private async happyHourFields(owner: OwnerContext, branchId: string, b: HappyHourBody) {
    if (b.endMinute <= b.startMinute) throw CatalogErrors.invalidHours();
    const categoryIds = [...new Set(b.categoryIds)];
    for (const c of categoryIds) await this.categoryInBranch(owner, c, branchId);
    return {
      name: b.name.trim(),
      days: [...new Set(b.days)].sort((x, y) => x - y),
      startMinute: b.startMinute,
      endMinute: b.endMinute,
      discountBp: b.discountBp,
      categoryIds,
    };
  }

  private async ownedHappyHour(owner: OwnerContext, id: string) {
    const h = await this.repo.findHappyHour(id);
    if (!h || (await this.repo.branchTenant(h.branchId)) !== owner.tenantId) throw CatalogErrors.happyHourNotFound();
    return h;
  }

  // ── Access checks (another business's data looks "not found") ──

  private async assertBranch(owner: OwnerContext, branchId: string) {
    if ((await this.repo.branchTenant(branchId)) !== owner.tenantId) throw CatalogErrors.branchNotFound();
  }

  private async ownedCategory(owner: OwnerContext, id: string) {
    const c = await this.repo.findCategory(id);
    if (!c || (await this.repo.branchTenant(c.branchId)) !== owner.tenantId) throw CatalogErrors.categoryNotFound();
    return c;
  }

  private async categoryInBranch(owner: OwnerContext, categoryId: string, branchId: string) {
    const c = await this.ownedCategory(owner, categoryId);
    if (c.branchId !== branchId) throw CatalogErrors.categoryNotFound();
  }

  private async ownedProduct(owner: OwnerContext, id: string) {
    const p = await this.repo.findProduct(id);
    if (!p || (await this.repo.branchTenant(p.branchId)) !== owner.tenantId) throw CatalogErrors.productNotFound();
    return p;
  }
}

/** Gives ids to new groups/options (keeps existing ids) and checks min/max make sense. */
export function normalizeModifierGroups(groups: ModifierGroupInput[]): ModifierGroupView[] {
  return groups.map((g) => {
    if (g.minSelect > g.maxSelect) {
      throw CatalogErrors.invalidModifiers(`${g.name}: minimum (${g.minSelect}) is greater than maximum (${g.maxSelect})`);
    }
    if (g.minSelect > g.modifiers.length) {
      throw CatalogErrors.invalidModifiers(`${g.name}: minimum (${g.minSelect}) is greater than the number of options`);
    }
    return {
      id: g.id ?? newId(),
      name: g.name.trim(),
      minSelect: g.minSelect,
      maxSelect: Math.min(g.maxSelect, g.modifiers.length),
      modifiers: g.modifiers.map((m) => ({ id: m.id ?? newId(), name: m.name.trim(), extraPrice: m.extraPrice ?? 0 })),
    };
  });
}

const categoryView = ({ id, name, color, sortOrder }: CategoryRecord): CategoryView => ({ id, name, color, sortOrder });
const productView = ({ branchId: _b, ...p }: ProductRecord): ProductView => p;
const happyHourView = ({ branchId: _b, ...h }: HappyHourRecord): HappyHourView => h;
