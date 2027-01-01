require('dotenv').config();
const { BlogStore, handleBlogErrors } = require('../models/blog');
const { MembershipStore } = require('../models/membership');
const { PlaylistStore } = require('../models/playlist');
const {
	SharedArticleError,
	SHARED_PER_COURSE,
	lessonArticleHtml,
	sourceLesson,
	lessonOptions,
} = require('../utilis/sharedArticles');

/**
 * Blog route handler - manages all blog-related endpoints
 */
const blog_route = (app) => {
	const pool = app.locals.pool;
	const store = new BlogStore(pool);
	const playlists = new PlaylistStore(pool);

	/** The playlist or Series an article is linked to must exist (and a Series must be a Series) */
	const checkLink = async (post) => {
		if (post.linked_playlist_id) {
			const r = await pool.query('SELECT 1 FROM playlists WHERE id = $1', [post.linked_playlist_id]);
			if (!r.rowCount) return 'That playlist no longer exists';
			if (post.playlist_after_video_id) {
				const v = await pool.query('SELECT 1 FROM playlist_videos WHERE id = $1 AND playlist_id = $2', [
					post.playlist_after_video_id,
					post.linked_playlist_id,
				]);
				if (!v.rowCount) return 'That video is no longer in the playlist';
			}
			// After all the free videos: Series Pass only
			if (await playlists.articlePastFree(post.linked_playlist_id, post.playlist_after_video_id)) post.visibility = 'series_pass';
		}
		if (post.linked_course_id) {
			const r = await pool.query('SELECT 1 FROM courses WHERE id = $1 AND is_series', [post.linked_course_id]);
			if (!r.rowCount) return 'That Series no longer exists';
		}
		return null;
	};

	/**
	 * An article made from a course's article lesson: its text is the
	 * lesson's and it's for Series Pass members. `requested` is the
	 * source_lesson_id sent (undefined: keep the current one, null: unlink).
	 * Returns the lesson id to store (undefined: unchanged).
	 */
	const applySourceLesson = async (post, requested, postId = null) => {
		let lessonId = requested;
		if (lessonId === undefined && postId) {
			lessonId = (await pool.query('SELECT source_lesson_id FROM blog_posts WHERE id = $1', [postId])).rows[0]?.source_lesson_id ?? null;
			if (!lessonId) return undefined;
		}
		if (!lessonId) return requested === null ? null : undefined;
		const lesson = await sourceLesson(pool, Number(lessonId), postId);
		post.content = lessonArticleHtml(lesson.content_text);
		post.visibility = 'series_pass';
		return lesson.id;
	};

	/** The course an article was shared from, for its link back */
	const fromCourse = async (post) => {
		if (!post.source_lesson_id) return null;
		const r = await pool.query(
			`SELECT c.id, c.title FROM lessons l JOIN modules m ON m.id = l.module_id JOIN courses c ON c.id = m.course_id
			 WHERE l.id = $1`,
			[post.source_lesson_id]
		);
		return r.rows[0] || null;
	};

	/** { kind, id, title } of what an article is linked to, or null */
	const linkOf = async (post) => {
		if (post.linked_playlist_id) {
			const r = await pool.query('SELECT id, title FROM playlists WHERE id = $1', [post.linked_playlist_id]);
			return r.rows[0] ? { kind: 'playlist', ...r.rows[0] } : null;
		}
		if (post.linked_course_id) {
			const r = await pool.query('SELECT id, title FROM courses WHERE id = $1', [post.linked_course_id]);
			return r.rows[0] ? { kind: 'series', ...r.rows[0] } : null;
		}
		return null;
	};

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
				linked_playlist_id: req.body.linked_playlist_id,
				linked_course_id: req.body.linked_course_id,
				playlist_after_video_id: req.body.playlist_after_video_id,
				tags: req.body.tags || [],
				media: req.body.media || [],
			};

			const sourceId = await applySourceLesson(post, req.body.source_lesson_id);

			// Validate blog post data
			const { error } = handleBlogErrors(post);
			if (error) {
				return res.status(400).json({ error: error.details[0].message });
			}
			const linkError = await checkLink(post);
			if (linkError) return res.status(400).json({ error: linkError });

			const newPost = await store.create(post);
			if (sourceId) {
				await pool.query('UPDATE blog_posts SET source_lesson_id = $2 WHERE id = $1', [newPost.id, sourceId]);
				newPost.source_lesson_id = sourceId;
			}
			return res.status(201).json({
				message: 'Blog post created successfully',
				post: newPost,
			});
		} catch (error) {
			if (error instanceof SharedArticleError) return res.status(400).json({ error: error.message });
			if (error.code === '23505' || /blog_posts_source_lesson_unique/.test(error.message)) {
				return res.status(409).json({ error: 'That lesson is already shared as another article' });
			}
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
				linked_playlist_id: req.body.linked_playlist_id,
				linked_course_id: req.body.linked_course_id,
				playlist_after_video_id: req.body.playlist_after_video_id,
				tags: req.body.tags,
				media: req.body.media,
			};

			const sourceId = await applySourceLesson(post, req.body.source_lesson_id, postId);

			// Validate blog post data
			const { error } = handleBlogErrors(post);
			if (error) {
				return res.status(400).json({ error: error.details[0].message });
			}
			const linkError = await checkLink(post);
			if (linkError) return res.status(400).json({ error: linkError });

			const updatedPost = await store.update(post, postId);
			if (!updatedPost) {
				return res.status(404).json({ error: 'Blog post not found' });
			}
			if (sourceId !== undefined) {
				// Unlinked (null): the article keeps the lesson's last text
				await pool.query('UPDATE blog_posts SET source_lesson_id = $2 WHERE id = $1', [postId, sourceId]);
			}

			return res.status(200).json({
				message: 'Blog post updated successfully',
				post: updatedPost,
			});
		} catch (error) {
			if (error instanceof SharedArticleError) return res.status(400).json({ error: error.message });
			if (error.code === '23505' || /blog_posts_source_lesson_unique/.test(error.message)) {
				return res.status(409).json({ error: 'That lesson is already shared as another article' });
			}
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
	 * Publish a draft at a set time (the scheduler publishes it):
	 * PUT /admin/blog/post/:id/schedule { at }   DELETE to cancel
	 */
	const schedule = async (req, res) => {
		const id = parseInt(req.params.id);
		if (!Number.isInteger(id)) return res.status(400).json({ error: 'Invalid post id' });
		try {
			const pool = req.app.locals.pool;
			if (req.method === 'DELETE') {
				const r = await pool.query('UPDATE blog_posts SET scheduled_at = NULL WHERE id = $1 RETURNING id', [id]);
				return r.rowCount ? res.status(200).json({ scheduled_at: null }) : res.status(404).json({ error: 'Blog post not found' });
			}
			const at = new Date(req.body?.at);
			if (Number.isNaN(at.getTime())) return res.status(400).json({ error: 'Choose a date and time' });
			if (at.getTime() < Date.now() + 60000) return res.status(400).json({ error: 'Choose a time at least a minute from now' });
			const r = await pool.query(
				"UPDATE blog_posts SET scheduled_at = $2 WHERE id = $1 AND status = 'draft' RETURNING scheduled_at",
				[id, at]
			);
			if (r.rowCount) return res.status(200).json(r.rows[0]);
			const exists = await pool.query('SELECT 1 FROM blog_posts WHERE id = $1', [id]);
			return exists.rowCount
				? res.status(400).json({ error: 'This article is already published' })
				: res.status(404).json({ error: 'Blog post not found' });
		} catch (error) {
			console.error('Schedule blog post error:', error);
			return res.status(500).json({ error: 'Failed to schedule the article' });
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
	/**
	 * GET /admin/blog/link-options: the playlists and Series an article can be
	 * linked to (drafts included, marked), for the editor's "Link to" choice
	 */
	app.get('/admin/blog/link-options', authenticationToken, requireAdmin, async (req, res) => {
		try {
			const [playlists, series] = await Promise.all([
				pool.query(
					`SELECT p.id, p.title, p.status = 'published' AS published, p.free_count,
					        COALESCE(json_agg(json_build_object('id', v.id, 'title', v.title) ORDER BY v.position, v.id)
					                 FILTER (WHERE v.id IS NOT NULL), '[]') AS videos
					 FROM playlists p LEFT JOIN playlist_videos v ON v.playlist_id = p.id
					 GROUP BY p.id ORDER BY p.title`
				),
				pool.query(`SELECT id, title, is_published AS published FROM courses WHERE is_series ORDER BY title`),
			]);
			return res.status(200).json({ playlists: playlists.rows, series: series.rows });
		} catch (error) {
			console.error('Article link options error:', error);
			return res.status(500).json({ error: 'Failed to load the playlists and Series' });
		}
	});

	// Course article lessons an article can be made from (two per course)
	app.get('/admin/blog/lesson-options', authenticationToken, requireAdmin, async (req, res) => {
		try {
			return res.status(200).json({ per_course: SHARED_PER_COURSE, lessons: await lessonOptions(pool) });
		} catch (error) {
			console.error('Lesson options error:', error);
			return res.status(500).json({ error: 'Failed to load the course articles' });
		}
	});
	// One lesson's text, as the article will show it
	app.get('/admin/blog/lesson-options/:id', authenticationToken, requireAdmin, async (req, res) => {
		try {
			const r = await pool.query(
				`SELECT l.id, l.title, l.content_text, c.id AS course_id, c.title AS course_title
				 FROM lessons l JOIN modules m ON m.id = l.module_id JOIN courses c ON c.id = m.course_id
				 WHERE l.id = $1 AND l.lesson_type = 'article'`,
				[parseInt(req.params.id)]
			);
			const l = r.rows[0];
			if (!l) return res.status(404).json({ error: 'That lesson no longer exists' });
			const { content_text, ...rest } = l;
			return res.status(200).json({ ...rest, content: lessonArticleHtml(content_text) });
		} catch (error) {
			console.error('Lesson text error:', error);
			return res.status(500).json({ error: 'Failed to load the lesson' });
		}
	});
	app.get('/admin/blog/posts', authenticationToken, requireAdmin, index);
	app.get('/admin/blog/post/:id', authenticationToken, requireAdmin, show);
	app.post('/admin/blog/post', authenticationToken, requireAdmin, create);
	app.put('/admin/blog/post/:id', authenticationToken, requireAdmin, update);
	app.put('/admin/blog/post/:id/status', authenticationToken, requireAdmin, setStatus);
	app.put('/admin/blog/post/:id/schedule', authenticationToken, requireAdmin, schedule);
	app.delete('/admin/blog/post/:id/schedule', authenticationToken, requireAdmin, schedule);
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
			const pass = req.user?.is_admin || (await new MembershipStore(pool).seriesArticlesOpen(req.user.id));
			const result = await pool.query(
				`SELECT id, title, slug, excerpt, banner_image, banner_focus, visibility, published_at, created_at,
				        linked_playlist_id, linked_course_id
				 FROM blog_posts
				 WHERE status = 'published' AND visibility = ANY($1)
				 ORDER BY COALESCE(published_at, created_at) DESC`,
				// ?all=1: the in-app Articles library, every article: public and
				// members-only open, Series Pass ones listed and marked locked
				// for members without the Pass
				req.query.all ? [['public', 'signed_in', 'series_pass']] : [pass ? ['signed_in', 'series_pass'] : ['signed_in']]
			);
			const articles = req.query.all
				? result.rows.map((a) => ({ ...a, locked: a.visibility === 'series_pass' && !pass }))
				: result.rows;
			return res.status(200).json({ articles, has_pass: !!pass });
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
	/**
	 * GET /members/articles/linked?playlist=ID or ?series=ID: the published
	 * articles linked to that playlist or Series (a Series also lists those
	 * placed in its playlist), oldest first. Series Pass
	 * articles are listed for everyone, marked locked for those without access.
	 */
	app.get('/members/articles/linked', authenticationToken, async (req, res) => {
		try {
			const playlist = Number(req.query.playlist) || null;
			const series = Number(req.query.series) || null;
			if (!playlist === !series) return res.status(400).json({ error: 'Give a playlist or a series' });
			const pass = req.user?.is_admin || (await new MembershipStore(pool).seriesArticlesOpen(req.user.id));
			const result = await pool.query(
				`SELECT id, title, slug, excerpt, visibility, published_at, linked_playlist_id,
				        -- Where it sits in the Series: after this lesson (null: at the start of its playlist)
				        (SELECT pv.lesson_id FROM playlist_videos pv WHERE pv.id = blog_posts.playlist_after_video_id) AS after_lesson_id
				 FROM blog_posts
				 WHERE status = 'published' AND ${
						playlist
							? 'linked_playlist_id = $1'
							: // A Series: its own articles, and those placed in its playlist
								'(linked_course_id = $1 OR linked_playlist_id IN (SELECT id FROM playlists WHERE course_id = $1))'
					}
				 ORDER BY COALESCE(published_at, created_at)`,
				[playlist || series]
			);
			const articles = result.rows.map((a) => ({ ...a, locked: a.visibility === 'series_pass' && !pass }));
			return res.status(200).json({ articles });
		} catch (error) {
			console.error('Linked articles error:', error);
			return res.status(500).json({ error: 'Failed to retrieve the articles' });
		}
	});

	app.get('/members/articles/:slug', authenticationToken, async (req, res) => {
		try {
			const post = await store.getBySlug(req.params.slug, { includePrivate: true });
			if (!post) {
				const moved = await store.findRedirect(req.params.slug, { includePrivate: true });
				if (moved) return res.status(200).json({ moved });
				return res.status(404).json({ error: 'Article not found' });
			}
			if (post.visibility === 'series_pass' && !req.user?.is_admin) {
				const member = await new MembershipStore(pool).seriesArticlesOpen(req.user.id);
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
			return res.status(200).json({ ...post, linked: await linkOf(post), from_course: await fromCourse(post) });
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
