require('dotenv').config();
const Joi = require('joi');

const DEFAULT_AUTHOR = 'Raphael Smith';

/**
 * URL slug from a title: accents dropped (sōng -> song), apostrophes removed
 * (beginner's -> beginners), everything else non-alphanumeric becomes '-'.
 */
const slugify = (title) =>
	title
		.normalize('NFKD')
		.replace(/[\u0300-\u036f]/g, '')
		.toLowerCase()
		.replace(/['\u2018\u2019\u02bc`]/g, '')
		.replace(/[^a-z0-9]+/g, '-')
		.replace(/^-+|-+$/g, '');

/**
 * Keep a post's previous slug so its old address redirects. A slug the post
 * is moving back to is no longer old.
 */
const recordOldSlug = async (client, oldSlug, newSlug, postId) => {
	await client.query('DELETE FROM blog_slug_redirects WHERE old_slug = $1', [newSlug]);
	await client.query(
		`INSERT INTO blog_slug_redirects (old_slug, post_id) VALUES ($1, $2)
		 ON CONFLICT (old_slug) DO UPDATE SET post_id = EXCLUDED.post_id`,
		[oldSlug, postId]
	);
};

class BlogStore {
	constructor(pool) {
		this.pool = pool;
	}

	/**
	 * Get all blog posts with optional filtering
	 */
	async index(filters = {}) {
		try {
			let sql = `
				SELECT 
					bp.*,
					ARRAY_AGG(DISTINCT bt.tag_name) FILTER (WHERE bt.tag_name IS NOT NULL) as tags,
					ARRAY_AGG(DISTINCT bm.media_url) FILTER (WHERE bm.media_url IS NOT NULL) as media_urls,
					ARRAY_AGG(DISTINCT bm.media_type) FILTER (WHERE bm.media_type IS NOT NULL) as media_types
				FROM blog_posts bp
				LEFT JOIN blog_tags bt ON bp.id = bt.post_id
				LEFT JOIN blog_media bm ON bp.id = bm.post_id
			`;

			const params = [];
			const conditions = [];

			// Filter by status
			if (filters.status) {
				conditions.push(`bp.status = $${params.length + 1}`);
				params.push(filters.status);
			}

			// Private (e-learning only) articles are left out unless asked for:
			// only the admin list and the members' route include them
			if (!filters.includePrivate) conditions.push(`bp.visibility = 'public'`);

			// Filter by tags
			if (filters.tags && filters.tags.length > 0) {
				conditions.push(`bp.id IN (
					SELECT post_id FROM blog_tags 
					WHERE tag_name = ANY($${params.length + 1})
				)`);
				params.push(filters.tags);
			}

			// Filter by search term (title or excerpt)
			if (filters.search) {
				conditions.push(`(
					bp.title ILIKE $${params.length + 1} OR 
					bp.excerpt ILIKE $${params.length + 1}
				)`);
				params.push(`%${filters.search}%`);
			}

			if (conditions.length > 0) {
				sql += ` WHERE ${conditions.join(' AND ')}`;
			}

			sql += `
				GROUP BY bp.id
				ORDER BY 
					CASE WHEN bp.status = 'published' THEN bp.published_at ELSE bp.created_at END DESC
			`;

			// Add limit if specified
			if (filters.limit) {
				sql += ` LIMIT $${params.length + 1}`;
				params.push(filters.limit);
			}

			const res = await this.pool.query(sql, params);
			return res.rows;
		} catch (error) {
			throw new Error(`Can't retrieve blog posts: ${error}`);
		}
	}

	/**
	 * Get published posts for public display
	 */
	async getPublishedPosts(limit = null) {
		return await this.index({
			status: 'published',
			limit: limit,
		});
	}

	/**
	 * Get single blog post by ID
	 */
	async show(id) {
		try {
			const sql = `
				SELECT 
					bp.*,
					ARRAY_AGG(DISTINCT bt.tag_name) FILTER (WHERE bt.tag_name IS NOT NULL) as tags,
					ARRAY_AGG(DISTINCT bm.media_url) FILTER (WHERE bm.media_url IS NOT NULL) as media_urls,
					ARRAY_AGG(DISTINCT bm.media_type) FILTER (WHERE bm.media_type IS NOT NULL) as media_types
				FROM blog_posts bp
				LEFT JOIN blog_tags bt ON bp.id = bt.post_id
				LEFT JOIN blog_media bm ON bp.id = bm.post_id
				WHERE bp.id = $1
				GROUP BY bp.id
			`;
			const res = await this.pool.query(sql, [id]);
			return res.rows[0];
		} catch (error) {
			throw new Error(`Can't find blog post: ${error}`);
		}
	}

	/**
	 * Get blog post by slug for public access
	 */
	async getBySlug(slug, { includePrivate = false } = {}) {
		try {
			const sql = `
				SELECT 
					bp.*,
					ARRAY_AGG(DISTINCT bt.tag_name) FILTER (WHERE bt.tag_name IS NOT NULL) as tags,
					ARRAY_AGG(DISTINCT bm.media_url) FILTER (WHERE bm.media_url IS NOT NULL) as media_urls,
					ARRAY_AGG(DISTINCT bm.media_type) FILTER (WHERE bm.media_type IS NOT NULL) as media_types
				FROM blog_posts bp
				LEFT JOIN blog_tags bt ON bp.id = bt.post_id
				LEFT JOIN blog_media bm ON bp.id = bm.post_id
				WHERE bp.slug = $1 AND bp.status = 'published' AND (bp.visibility = 'public' OR $2::boolean)
				GROUP BY bp.id
			`;
			const res = await this.pool.query(sql, [slug, includePrivate]);
			return res.rows[0];
		} catch (error) {
			throw new Error(`Can't find blog post by slug: ${error}`);
		}
	}

	/**
	 * Publish or unpublish a post without touching its content. Unpublishing
	 * keeps the post as a draft (nothing is deleted) and keeps its original
	 * publication date for when it returns.
	 */
	async setStatus(id, status) {
		try {
			const sql = `
				UPDATE blog_posts SET
					status = $1::varchar,
					published_at = CASE WHEN $1::varchar = 'published' THEN COALESCE(published_at, CURRENT_TIMESTAMP) ELSE published_at END,
					-- Published by hand: a scheduled time no longer applies
					scheduled_at = CASE WHEN $1::varchar = 'published' THEN NULL ELSE scheduled_at END,
					updated_at = CURRENT_TIMESTAMP
				WHERE id = $2
				RETURNING id, status, published_at, slug
			`;
			const res = await this.pool.query(sql, [status, id]);
			return res.rows[0] || null;
		} catch (error) {
			throw new Error(`Can't change blog post status: ${error}`);
		}
	}

	/**
	 * The current slug of the published post that used to live at oldSlug
	 */
	async findRedirect(oldSlug, { includePrivate = false } = {}) {
		try {
			const res = await this.pool.query(
				`SELECT bp.slug FROM blog_slug_redirects r
				 JOIN blog_posts bp ON bp.id = r.post_id
				 WHERE r.old_slug = $1 AND bp.status = 'published' AND (bp.visibility = 'public' OR $2::boolean)`,
				[oldSlug, includePrivate]
			);
			return res.rows[0]?.slug || null;
		} catch (error) {
			throw new Error(`Can't look up slug redirect: ${error}`);
		}
	}

	/**
	 * Generate unique slug from title
	 */
	async generateSlug(title, excludeId = null) {
		const baseSlug = slugify(title);

		let slug = baseSlug;
		let counter = 1;

		while (await this.slugExists(slug, excludeId)) {
			slug = `${baseSlug}-${counter}`;
			counter++;
		}

		return slug;
	}

	/**
	 * Check if slug exists
	 */
	async slugExists(slug, excludeId = null) {
		try {
			// A slug is taken if a post uses it now, or another post used to
			// (its old address must keep redirecting there)
			let sql = `SELECT (SELECT COUNT(*) FROM blog_posts WHERE slug = $1${
				excludeId ? ' AND id != $2' : ''
			}) + (SELECT COUNT(*) FROM blog_slug_redirects WHERE old_slug = $1${
				excludeId ? ' AND post_id != $2' : ''
			}) AS count`;
			const params = [slug];

			if (excludeId) params.push(excludeId);

			const res = await this.pool.query(sql, params);
			return parseInt(res.rows[0].count) > 0;
		} catch (error) {
			throw new Error(`Can't check slug existence: ${error}`);
		}
	}

	/**
	 * Create new blog post
	 */
	async create(post) {
		const client = await this.pool.connect();
		try {
			await client.query('BEGIN');

			// Generate slug
			const slug = await this.generateSlug(post.title);

			// Create blog post
			const postSql = `
				INSERT INTO blog_posts 
				(title, content, excerpt, author, banner_image, slug, meta_description, status, published_at,
				 banner_focus, visibility, linked_playlist_id, linked_course_id, playlist_after_video_id) 
				VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, COALESCE($10, '50% 50%'), COALESCE($11, 'public'), $12, $13, $14) 
				RETURNING *
			`;

			const publishedAt = post.status === 'published' ? new Date() : null;

			const postRes = await client.query(postSql, [
				post.title,
				post.content,
				post.excerpt,
				post.author || DEFAULT_AUTHOR,
				post.banner_image,
				slug,
				post.meta_description,
				post.status || 'draft',
				publishedAt,
				post.banner_focus || null,
				post.visibility || null,
				post.linked_playlist_id || null,
				post.linked_course_id || null,
				(post.linked_playlist_id && post.playlist_after_video_id) || null,
			]);

			const newPost = postRes.rows[0];

			// Add tags
			if (post.tags && post.tags.length > 0) {
				await this.addTags(client, newPost.id, post.tags);
			}

			// Add media
			if (post.media && post.media.length > 0) {
				await this.addMedia(client, newPost.id, post.media);
			}

			await client.query('COMMIT');
			return await this.show(newPost.id);
		} catch (error) {
			await client.query('ROLLBACK');
			throw new Error(`Could not create blog post: ${error}`);
		} finally {
			client.release();
		}
	}

	/**
	 * Update existing blog post
	 */
	async update(post, id) {
		const client = await this.pool.connect();
		try {
			await client.query('BEGIN');

			// Get current post to check for slug changes
			const currentPost = await this.show(id);
			if (!currentPost) {
				throw new Error('Blog post not found');
			}

			// Generate new slug if title changed
			let slug = currentPost.slug;
			if (post.title && post.title !== currentPost.title) {
				slug = await this.generateSlug(post.title, id);
			}

			// First publication sets the date; unpublishing keeps it, so a post
			// that is republished returns with its original date
			let publishedAt = currentPost.published_at;
			if (post.status === 'published' && !publishedAt) {
				publishedAt = new Date();
			}

			if (slug !== currentPost.slug) {
				await recordOldSlug(client, currentPost.slug, slug, id);
			}

			// Update blog post
			const postSql = `
				UPDATE blog_posts SET 
					title = $1,
					content = $2,
					excerpt = $3,
					author = $4,
					banner_image = $5,
					slug = $6,
					meta_description = $7,
					status = $8::varchar,
					published_at = $9,
					scheduled_at = CASE WHEN $8::varchar = 'published' THEN NULL ELSE scheduled_at END,
					banner_focus = COALESCE($10, banner_focus),
					visibility = COALESCE($12, visibility),
					-- The link changes only when the editor sends it (null = no link)
					linked_playlist_id = CASE WHEN $13 THEN $14::int ELSE linked_playlist_id END,
					linked_course_id = CASE WHEN $13 THEN $15::int ELSE linked_course_id END,
					playlist_after_video_id = CASE WHEN $13 THEN $16::int ELSE playlist_after_video_id END,
					updated_at = CURRENT_TIMESTAMP
				WHERE id = $11 
				RETURNING *
			`;

			await client.query(postSql, [
				post.title,
				post.content,
				post.excerpt,
				post.author || DEFAULT_AUTHOR,
				post.banner_image,
				slug,
				post.meta_description,
				post.status,
				publishedAt,
				post.banner_focus || null,
				id,
				post.visibility || null,
				post.linked_playlist_id !== undefined || post.linked_course_id !== undefined,
				post.linked_playlist_id || null,
				post.linked_course_id || null,
				(post.linked_playlist_id && post.playlist_after_video_id) || null,
			]);

			// Update tags
			if (post.tags !== undefined) {
				await this.replaceTags(client, id, post.tags);
			}

			// Update media
			if (post.media !== undefined) {
				await this.replaceMedia(client, id, post.media);
			}

			await client.query('COMMIT');
			return await this.show(id);
		} catch (error) {
			await client.query('ROLLBACK');
			throw new Error(`Could not update blog post: ${error}`);
		} finally {
			client.release();
		}
	}

	/**
	 * Delete blog post
	 */
	async delete(id) {
		const client = await this.pool.connect();
		try {
			await client.query('BEGIN');

			// Get post before deletion for cleanup
			const post = await this.show(id);
			if (!post) {
				throw new Error('Blog post not found');
			}

			// Delete tags and media (CASCADE should handle this, but explicit is better)
			await client.query('DELETE FROM blog_tags WHERE post_id = $1', [id]);
			await client.query('DELETE FROM blog_media WHERE post_id = $1', [id]);

			// Delete post
			const deleteRes = await client.query(
				'DELETE FROM blog_posts WHERE id = $1 RETURNING *',
				[id]
			);

			await client.query('COMMIT');
			return deleteRes.rows[0];
		} catch (error) {
			await client.query('ROLLBACK');
			throw new Error(`Could not delete blog post: ${error}`);
		} finally {
			client.release();
		}
	}

	/**
	 * Add tags to a post
	 */
	async addTags(client, postId, tags) {
		if (!tags || tags.length === 0) return;

		const tagSql = 'INSERT INTO blog_tags (post_id, tag_name) VALUES ($1, $2)';
		for (const tag of tags) {
			if (tag && tag.trim()) {
				await client.query(tagSql, [postId, tag.trim().toLowerCase()]);
			}
		}
	}

	/**
	 * Replace all tags for a post
	 */
	async replaceTags(client, postId, tags) {
		// Remove existing tags
		await client.query('DELETE FROM blog_tags WHERE post_id = $1', [postId]);

		// Add new tags
		if (tags && tags.length > 0) {
			await this.addTags(client, postId, tags);
		}
	}

	/**
	 * Add media to a post
	 */
	async addMedia(client, postId, mediaItems) {
		if (!mediaItems || mediaItems.length === 0) return;

		const mediaSql =
			'INSERT INTO blog_media (post_id, media_url, media_type, caption) VALUES ($1, $2, $3, $4)';
		for (const media of mediaItems) {
			if (media && media.url) {
				await client.query(mediaSql, [
					postId,
					media.url,
					media.type || 'image',
					media.caption || null,
				]);
			}
		}
	}

	/**
	 * Replace all media for a post
	 */
	async replaceMedia(client, postId, mediaItems) {
		// Remove existing media
		await client.query('DELETE FROM blog_media WHERE post_id = $1', [postId]);

		// Add new media
		if (mediaItems && mediaItems.length > 0) {
			await this.addMedia(client, postId, mediaItems);
		}
	}

	/**
	 * Get all unique tags
	 */
	async getAllTags() {
		try {
			const sql = `
				SELECT 
					tag_name,
					COUNT(*) as post_count
				FROM blog_tags bt
				JOIN blog_posts bp ON bt.post_id = bp.id
				WHERE bp.status = 'published' AND bp.visibility = 'public'
				GROUP BY tag_name
				ORDER BY post_count DESC, tag_name ASC
			`;
			const res = await this.pool.query(sql);
			return res.rows;
		} catch (error) {
			throw new Error(`Can't retrieve tags: ${error}`);
		}
	}

	/**
	 * Get posts by tag
	 */
	async getPostsByTag(tagName, limit = null) {
		return await this.index({
			status: 'published',
			tags: [tagName],
			limit: limit,
		});
	}
}

/**
 * Validation schema for blog posts
 */
/** Who can read a published article (see the article-visibility migration) */
const VISIBILITIES = ['public', 'signed_in', 'series_pass'];

function handleBlogErrors(post) {
	const blogSchema = Joi.object({
		title: Joi.string().min(1).max(200).required(),
		content: Joi.string().max(31457280).required(),
		excerpt: Joi.string().max(500).required(),
		author: Joi.string().default(DEFAULT_AUTHOR),
		banner_image: Joi.string().uri().allow(''),
		// "X% Y%": the part of the banner kept in view when it is cropped
		banner_focus: Joi.string().pattern(/^\d{1,3}% \d{1,3}%$/),
		meta_description: Joi.string().max(160).allow(''),
		status: Joi.string().valid('draft', 'published').default('draft'),
		visibility: Joi.string().valid(...VISIBILITIES),
		// Optional: the one playlist or Series the article belongs to
		linked_playlist_id: Joi.number().integer().positive().allow(null),
		linked_course_id: Joi.number().integer().positive().allow(null),
		// Its place in the playlist: after this video (null = at the start)
		playlist_after_video_id: Joi.number().integer().positive().allow(null),
		tags: Joi.array().items(Joi.string().max(50)).default([]),
		media: Joi.array()
			.items(
				Joi.object({
					url: Joi.string().uri().required(),
					type: Joi.string().valid('image', 'video').default('image'),
					caption: Joi.string().max(200).allow(''),
				})
			)
			.default([]),
	}).custom((v, h) =>
		v.linked_playlist_id && v.linked_course_id
			? h.message('Link the article to a playlist or a Series, not both')
			: v
	);

	return blogSchema.validate(post);
}

module.exports = { BlogStore, handleBlogErrors, VISIBILITIES };
