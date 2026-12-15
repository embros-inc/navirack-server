<?php
/**
 * Navirack: prepended to every PHP script of the phpMyAdmin container (auto_prepend_file).
 * The container is only reachable from the panel, on the internal network, without published port.
 * Every request must carry the key the panel set when it started the container (X-Navirack-Key):
 * anything else on the network (a site container, for instance) gets 403.
 */
(static function (): void {
	$key = (string) getenv('NAVIRACK_DBADMIN_KEY');
	$given = (string) ($_SERVER['HTTP_X_NAVIRACK_KEY'] ?? '');
	if (strlen($key) < 32 || !hash_equals($key, $given)) {
		http_response_code(403);
		header('Content-Type: text/plain; charset=utf-8');
		echo "Forbidden\n";
		exit;
	}
})();
