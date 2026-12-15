<?php
/**
 * Navirack database manager: entry point of the Adminer container (php -S … navirack.php).
 *
 * The container is only reachable from the panel, on the internal network, and has no published port.
 * Every request must carry the key the panel set when it started the container (X-Navirack-Key):
 * anything else on the network (a site container, for instance) gets 403 and cannot use Adminer as a
 * gateway to other servers. The panel also sends the database to open (X-Navirack-Db-*): this file
 * signs in with it, pins the server, the user and the database, and never shows a login form.
 */

namespace {
	$navirackKey = (string) getenv('NAVIRACK_DBADMIN_KEY');
	$given = (string) ($_SERVER['HTTP_X_NAVIRACK_KEY'] ?? '');
	if (strlen($navirackKey) < 32 || !hash_equals($navirackKey, $given)) {
		http_response_code(403);
		header('Content-Type: text/plain; charset=utf-8');
		echo "Forbidden\n";
		return true;
	}
	$path = (string) parse_url((string) ($_SERVER['REQUEST_URI'] ?? '/'), PHP_URL_PATH);
	if ($path !== '/' && $path !== '/index.php') {
		http_response_code(404);
		header('Content-Type: text/plain; charset=utf-8');
		echo "Not found\n";
		return true;
	}

	/** @return string the decoded header, or exit with 400 */
	function navirack_param(string $name): string {
		$raw = (string) ($_SERVER['HTTP_X_NAVIRACK_DB_' . strtoupper($name)] ?? '');
		$value = base64_decode($raw, true);
		if ($value === false || $value === '') {
			http_response_code(400);
			header('Content-Type: text/plain; charset=utf-8');
			echo "Missing database parameters\n";
			exit;
		}
		return $value;
	}

	$navirack = [
		'driver' => navirack_param('driver'),
		'server' => navirack_param('server'),
		'username' => navirack_param('username'),
		'password' => navirack_param('password'),
		'db' => navirack_param('db'),
	];
	if (!in_array($navirack['driver'], ['server', 'pgsql'], true)) {
		http_response_code(400);
		exit;
	}
	define('NAVIRACK_DB', $navirack);

	// Pins the connection: whatever the address says, only this server, this user and this database.
	foreach (['server', 'pgsql', 'sqlite', 'oracle', 'mssql', 'mongo', 'elastic', 'firebird', 'simpledb', 'clickhouse'] as $d) unset($_GET[$d]);
	$_GET[$navirack['driver']] = $navirack['server'];
	$_GET['username'] = $navirack['username'];
	$_GET['db'] = $navirack['db'];
	if ($navirack['driver'] === 'pgsql' && !isset($_GET['ns'])) $_GET['ns'] = 'public';
	// Signing out or in again makes no sense here: the panel opens the session.
	unset($_POST['logout'], $_POST['auth']);
}

namespace {
	function adminer_object() {
		// Adminer reads the password from its session: the panel already checked the user.
		$driver = NAVIRACK_DB['driver'];
		$_SESSION['pwds'][$driver][NAVIRACK_DB['server']][NAVIRACK_DB['username']] = NAVIRACK_DB['password'];
		// Defined here: Adminer\Plugin only exists once adminer.php is loaded.
		$login = new class extends \Adminer\Plugin {
			function name() {
				return 'Navirack';
			}

			function credentials() {
				return [NAVIRACK_DB['server'], NAVIRACK_DB['username'], NAVIRACK_DB['password']];
			}

			function login($login, $password) {
				return $login === NAVIRACK_DB['username'];
			}

			// No call to adminer.org from the user's browser.
			function verifyVersion() {
				return false;
			}

			function databases($flush = true) {
				return [NAVIRACK_DB['db']];
			}

			function loginForm() {
				echo '<p>' . \Adminer\h('Open the database manager again from the Navirack panel.') . "</p>\n";
				return true;
			}
		};
		return new \Adminer\Plugins([$login]);
	}

	chdir('/var/www/html');
	require '/var/www/html/adminer.php';
}
