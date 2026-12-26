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
  if ($p === 't-taken') {
    add_action('wp_footer', function () { echo 'AVANT'; });
    add_action('shutdown', function () { $h = ''; while (ob_get_level()) { $h = ob_get_clean() . $h; } echo str_replace('AVANT', 'APRES', $h); }, 0);
  }
  if ($p === 't-ip') { status_header(200); echo $_SERVER['REMOTE_ADDR']; exit; }
  if ($p === 't-big') {
    status_header(200); ini_set('memory_limit', '128M'); header('Content-Type: application/octet-stream');
    for ($i = 0; $i < 150; $i++) { echo str_repeat('x', 1048576); }
    exit;
  }
  if ($p === 't-flush') { echo 'x'; ob_flush(); flush(); }
});
