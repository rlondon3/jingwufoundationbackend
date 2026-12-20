require('dotenv').config();
const { BlogStore, handleBlogErrors } = require('../models/blog');
const { MembershipStore } = require('../models/membership');

/**
 * Blog route handler - manages all blog-related endpoints
 */
const blog_route = (app) => {
	const pool = app.locals.pool;
	const store = new BlogStore(pool);

	/**
	 * Get all blog posts (admin endpoint with filtering)
	 * GET /admin/blog/posts - requires admin authentication
	 */
	const index = async (req, res) => {
		try {
			const filters = {
				status: req.query.status,
				includePrivate: true,
				tags: req.query.tags ? req.query.tags.split(',') : undefined,
				search: req.query.search,
				limit: req.query.limit ? parseInt(req.query.limit) : undefined,
			};

			const posts = await store.index(filters);
			return res.status(200).json(posts);
		} catch (error) {
			console.error('Get blog posts error:', error);
			return res.status(500).json({ error: 'Failed to retrieve blog posts' });
		}
	};

	/**
	 * Get published blog posts for public display
	 * GET /blog/posts - public endpoint
	 */
	const getPublishedPosts = async (req, res) => {
		try {
			const limit = req.query.limit ? parseInt(req.query.limit) : null;
			const posts = await store.getPublishedPosts(limit);
			return res.status(200).json(posts);
		} catch (error) {
			console.error('Get published posts error:', error);
			return res.status(500).json({ error: 'Failed to retrieve blog posts' });
		}
	};

	/**
	 * Get single blog post by ID (admin)
	 * GET /admin/blog/post/:id - requires admin authentication
	 */
	const show = async (req, res) => {
		try {
			const post = await store.show(parseInt(req.params.id));
			if (!post) {
				return res.status(404).json({ error: 'Blog post not found' });
			}
			return res.status(200).json(post);
		} catch (error) {
			console.error('Get blog post error:', error);
			return res.status(500).json({ error: 'Failed to retrieve blog post' });
		}
	};

	/**
	 * Get single blog post by slug (public)
	 * GET /blog/post/:slug - public endpoint
	 */
	const getBySlug = async (req, res) => {
		try {
			const post = await store.getBySlug(req.params.slug);
			if (!post) {
				return res.status(404).json({ error: 'Blog post not found' });
			}
			return res.status(200).json(post);
		} catch (error) {
			console.error('Get blog post by slug error:', error);
			return res.status(500).json({ error: 'Failed to retrieve blog post' });
		}
	};

	/**
	 * Create new blog post
	 * POST /admin/blog/post - requires admin authentication
	 */
	const create = async (req, res) => {
		try {
			const post = {
				title: req.body.title,
				content: req.body.content,
				excerpt: req.body.excerpt,
				author: req.body.author || 'Raphael Smith',
				banner_image: req.body.banner_image,
				banner_focus: req.body.banner_focus,
				meta_description: req.body.meta_description,
				status: req.body.status || 'draft',
				visibility: req.body.visibility,
				tags: req.body.tags || [],
				media: req.body.media || [],
			};

			// Validate blog post data
			const { error } = handleBlogErrors(post);
			if (error) {
				return res.status(400).json({ error: error.details[0].message });
			}

			const newPost = await store.create(post);
			return res.status(201).json({
				message: 'Blog post created successfully',
				post: newPost,
			});
		} catch (error) {
			console.error('Create blog post error:', error);
			return res.status(500).json({ error: 'Failed to create blog post' });
		}
	};

	/**
	 * Update existing blog post
	 * PUT /admin/blog/post/:id - requires admin authentication
	 */
	const update = async (req, res) => {
		const postId = parseInt(req.params.id);

		try {
			const post = {
				title: req.body.title,
				content: req.body.content,
				excerpt: req.body.excerpt,
				author: req.body.author || 'Raphael Smith',
				banner_image: req.body.banner_image,
				banner_focus: req.body.banner_focus,
				meta_description: req.body.meta_description,
				status: req.body.status,
				visibility: req.body.visibility,
				tags: req.body.tags,
				media: req.body.media,
			};

			// Validate blog post data
			const { error } = handleBlogErrors(post);
			if (error) {
				return res.status(400).json({ error: error.details[0].message });
			}

			const updatedPost = await store.update(post, postId);
			if (!updatedPost) {
				return res.status(404).json({ error: 'Blog post not found' });
			}

			return res.status(200).json({
				message: 'Blog post updated successfully',
				post: updatedPost,
			});
		} catch (error) {
			console.error('Update blog post error:', error);
			return res.status(500).json({ error: 'Failed to update blog post' });
		}
	};

	/**
	 * Delete blog post
	 * DELETE /admin/blog/post/:id - requires admin authentication
	 */
	const deleteBlogPost = async (req, res) => {
		const postId = parseInt(req.params.id);

		try {
			const deletedPost = await store.delete(postId);
			if (!deletedPost) {
				return res.status(404).json({ error: 'Blog post not found' });
			}

			// Clean up Cloudinary images if they exist
			if (deletedPost.banner_image) {
				try {
					const {
						deleteImageDirect,
						extractPublicIdFromUrl,
					} = require('./cloudinary');
					const publicId = extractPublicIdFromUrl(deletedPost.banner_image);
					if (publicId) {
						await deleteImageDirect(publicId);
						console.log('Deleted Cloudinary banner image:', publicId);
					}
				} catch (imageError) {
					console.warn(
						'Failed to delete Cloudinary banner image:',
						imageError.message
					);
				}
			}

			return res.status(200).json({
				message: 'Blog post deleted successfully',
				post: deletedPost,
			});
		} catch (error) {
			console.error('Delete blog post error:', error);
			return res.status(500).json({ error: 'Failed to delete blog post' });
		}
	};

	/**
	 * Get all tags with post counts
	 * GET /blog/tags - public endpoint
	 */
	const getAllTags = async (req, res) => {
		try {
			const tags = await store.getAllTags();
			return res.status(200).json(tags);
		} catch (error) {
			console.error('Get tags error:', error);
			return res.status(500).json({ error: 'Failed to retrieve tags' });
		}
	};

	/**
	 * Get posts by tag
	 * GET /blog/tag/:tagName - public endpoint
	 */
	const getPostsByTag = async (req, res) => {
		try {
			const tagName = req.params.tagName;
			const limit = req.query.limit ? parseInt(req.query.limit) : null;
			const posts = await store.getPostsByTag(tagName, limit);
			return res.status(200).json({
				tag: tagName,
				posts: posts,
			});
		} catch (error) {
			console.error('Get posts by tag error:', error);
			return res.status(500).json({ error: 'Failed to retrieve posts by tag' });
		}
	};

	/**
	 * Search blog posts
	 * GET /blog/search - public endpoint
	 */
	const searchPosts = async (req, res) => {
		try {
			const { q: query, limit } = req.query;

			if (!query || query.trim().length < 2) {
				return res
					.status(400)
					.json({ error: 'Search query must be at least 2 characters' });
			}

			const filters = {
				status: 'published',
				search: query.trim(),
				limit: limit ? parseInt(limit) : null,
			};

			const posts = await store.index(filters);
			return res.status(200).json({
				query: query.trim(),
				results: posts.length,
				posts: posts,
			});
		} catch (error) {
			console.error('Search posts error:', error);
			return res.status(500).json({ error: 'Failed to search blog posts' });
		}
	};

	/**
	 * Get recent posts for landing page
	 * GET /blog/recent - public endpoint
	 */
	const getRecentPosts = async (req, res) => {
		try {
			const limit = req.query.limit ? parseInt(req.query.limit) : 3;
			const posts = await store.getPublishedPosts(limit);

			// Format for landing page cards
			const formattedPosts = posts.map((post) => ({
				id: post.id,
				title: post.title,
				excerpt: post.excerpt,
				banner_image: post.banner_image,
				published_at: post.published_at,
				slug: post.slug,
				tags: post.tags || [],
				author: post.author,
			}));

			return res.status(200).json(formattedPosts);
		} catch (error) {
			console.error('Get recent posts error:', error);
			return res.status(500).json({ error: 'Failed to retrieve recent posts' });
		}
	};

	/**
	 * Check if slug is available
	 * POST /admin/blog/check-slug - requires admin authentication
	 */
	const checkSlug = async (req, res) => {
		try {
			const { title, excludeId } = req.body;

			if (!title) {
				return res.status(400).json({ error: 'Title is required' });
			}

			const slug = await store.generateSlug(title, excludeId);
			const isAvailable = !(await store.slugExists(slug, excludeId));

			return res.status(200).json({
				title,
				suggestedSlug: slug,
				isAvailable,
			});
		} catch (error) {
			console.error('Check slug error:', error);
			return res
				.status(500)
				.json({ error: 'Failed to check slug availability' });
		}
	};

	/**
	 * Old share links: GET /api/meta/blog/:slug
	 * The www page now carries server-rendered title, description, canonical,
	 * Open Graph/Twitter tags and JSON-LD (frontend server/index.ts), so every
	 * visitor and crawler is sent there; one URL and one set of metadata per post.
	 */
	const getPostWithMetaTags = (req, res) => {
		res.redirect(301, `https://www.jingwupai.org/articles/${encodeURIComponent(req.params.slug)}`);
	};


	/**
	 * Publish or unpublish: PUT /admin/blog/post/:id/status { status }
	 */
	const setStatus = async (req, res) => {
		const id = parseInt(req.params.id);
		const { status } = req.body || {};
		if (!Number.isInteger(id) || !['draft', 'published'].includes(status)) {
			return res.status(400).json({ error: "status must be 'draft' or 'published'" });
		}
		try {
			const post = await store.setStatus(id, status);
			if (!post) return res.status(404).json({ error: 'Blog post not found' });
			return res.status(200).json({ post });
		} catch (error) {
			console.error('Set blog post status error:', error);
			return res.status(500).json({ error: 'Failed to change blog post status' });
		}
	};

	/**
	 * Where an old article address now lives: GET /blog/redirect/:slug
	 */
	const getRedirect = async (req, res) => {
		try {
			const slug = await store.findRedirect(req.params.slug);
			if (!slug) return res.status(404).json({ error: 'No redirect' });
			return res.status(200).json({ slug });
		} catch (error) {
			console.error('Blog redirect lookup error:', error);
			return res.status(500).json({ error: 'Failed to look up redirect' });
		}
	};

	// Import authentication middleware
	const { authenticationToken, requireAdmin } = require('../middleware/auth');

	// Admin routes (protected)
	app.get('/admin/blog/posts', authenticationToken, requireAdmin, index);
	app.get('/admin/blog/post/:id', authenticationToken, requireAdmin, show);
	app.post('/admin/blog/post', authenticationToken, requireAdmin, create);
	app.put('/admin/blog/post/:id', authenticationToken, requireAdmin, update);
	app.put('/admin/blog/post/:id/status', authenticationToken, requireAdmin, setStatus);
	app.delete(
		'/admin/blog/post/:id',
		authenticationToken,
		requireAdmin,
		deleteBlogPost
	);
	app.post(
		'/admin/blog/check-slug',
		authenticationToken,
		requireAdmin,
		checkSlug
	);

	// Public routes
	/**
	 * GET /members/articles: the published articles only for the e-learning,
	 * newest first. "Signed in" articles for everyone signed in; Series Pass
	 * articles only for members with access (and admins).
	 */
	app.get('/members/articles', authenticationToken, async (req, res) => {
		try {
			const pass = req.user?.is_admin || (await new MembershipStore(pool).hasAccess(req.user.id));
			const result = await pool.query(
				`SELECT id, title, slug, excerpt, banner_image, banner_focus, visibility, published_at, created_at
				 FROM blog_posts
				 WHERE status = 'published' AND visibility = ANY($1)
				 ORDER BY COALESCE(published_at, created_at) DESC`,
				[pass ? ['signed_in', 'series_pass'] : ['signed_in']]
			);
			return res.status(200).json({ articles: result.rows, has_pass: !!pass });
		} catch (error) {
			console.error('Members articles error:', error);
			return res.status(500).json({ error: 'Failed to retrieve the articles' });
		}
	});

	/**
	 * An article inside the e-learning: GET /members/articles/:slug, signed in.
	 * Public and "signed in" articles open for anyone signed in; Series Pass
	 * articles only for members with access (and admins). Others get 403 with
	 * just the title, so the page can offer the Series Pass.
	 */
	app.get('/members/articles/:slug', authenticationToken, async (req, res) => {
		try {
			const post = await store.getBySlug(req.params.slug, { includePrivate: true });
			if (!post) {
				const moved = await store.findRedirect(req.params.slug, { includePrivate: true });
				if (moved) return res.status(200).json({ moved });
				return res.status(404).json({ error: 'Article not found' });
			}
			if (post.visibility === 'series_pass' && !req.user?.is_admin) {
				const member = await new MembershipStore(pool).hasAccess(req.user.id);
				if (!member) {
					return res.status(403).json({
						error: 'This article is for Series Pass members.',
						needs: 'series_pass',
						title: post.title,
						excerpt: post.excerpt,
						banner_image: post.banner_image,
						banner_focus: post.banner_focus,
					});
				}
			}
			return res.status(200).json(post);
		} catch (error) {
			console.error('Members article error:', error);
			return res.status(500).json({ error: 'Failed to retrieve the article' });
		}
	});

	app.get('/blog/posts', getPublishedPosts);
	app.get('/blog/post/:slug', getBySlug);
	app.get('/blog/redirect/:slug', getRedirect);
	app.get('/api/meta/blog/:slug', getPostWithMetaTags); // old share links -> 301 to www
	app.get('/blog/tags', getAllTags);
	app.get('/blog/tag/:tagName', getPostsByTag);
	app.get('/blog/search', searchPosts);
	app.get('/blog/recent', getRecentPosts);
};

module.exports = blog_route;
