# Live Quiz Worker — deploy (once)
1. cd quiz-worker && npx wrangler login && npx wrangler deploy
2. Copy the printed https://aca-quiz.xxx.workers.dev into js/config.js -> QUIZ_API
3. In wrangler.toml set ALLOWED_ORIGIN to your site address, deploy again.
4. Push the site to GitHub. Admin: /admin/quiz   Students: /quiz
Rollback: remove the 'Live Quiz' line in js/admin.js; delete quiz/, quiz-worker/. Nothing else was changed.
