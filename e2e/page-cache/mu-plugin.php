<?php
add_action('template_redirect', function () {
  $p = trim(parse_url($_SERVER['REQUEST_URI'], PHP_URL_PATH), '/');
  if ($p === 't-cookie') { setcookie('who', 'v' . rand()); }
  if ($p === 't-session') { session_start(); $_SESSION['a'] = 1; }
  if ($p === 't-const') { define('DONOTCACHEPAGE', true); }
  if ($p === 't-nocache') { nocache_headers(); }
  if ($p === 't-vary') { header('Vary: Cookie'); }
  if ($p === 't-json') { header('Content-Type: application/json'); }
  if ($p === 't-500') { status_header(503); }
  if ($p === 't-flush') { echo 'x'; ob_flush(); flush(); }
});
