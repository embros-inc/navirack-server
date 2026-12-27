<?php
/**
 * Navirack: phpMyAdmin settings (included from /etc/phpmyadmin/conf.d). The panel sends the database to open
 * (X-Navirack-Db-*, base64) on every request, after checking the user: phpMyAdmin signs in with it
 * (auth_type config), sees only that database and never shows a login form or another server.
 */
$navirack = static function (string $name): string {
	$value = base64_decode((string) ($_SERVER['HTTP_X_NAVIRACK_DB_' . strtoupper($name)] ?? ''), true);
	if ($value === false || $value === '') {
		http_response_code(400);
		header('Content-Type: text/plain; charset=utf-8');
		echo "Missing database parameters\n";
		exit;
	}
	return $value;
};
if ($navirack('driver') !== 'server') {
	http_response_code(400);
	exit;
}
$cfg['Servers'] = [1 => [
	'auth_type' => 'config',
	'host' => $navirack('server'),
	'user' => $navirack('username'),
	'password' => $navirack('password'),
	'only_db' => [$navirack('db')],
	'AllowNoPassword' => false,
	'hide_connection_errors' => true,
]];
$cfg['ServerDefault'] = 1;
$cfg['AllowArbitraryServer'] = false;
$cfg['ShowServerInfo'] = false;
$cfg['ShowPhpInfo'] = false;
$cfg['ShowChgPassword'] = false;
$cfg['ShowCreateDb'] = false;
$cfg['VersionCheck'] = false;
$cfg['SendErrorReports'] = 'never';
$cfg['ShowGitRevision'] = false;
$cfg['ZeroConf'] = false;
// Bootstrap theme: its colours are CSS variables, which the panel's theme sets (navirack-theme.css).
$cfg['ThemeDefault'] = 'bootstrap';
$cfg['ThemeManager'] = false;
$cfg['NavigationDisplayLogo'] = false;
// One set of icons for the actions (their name on hover), text for the tabs. No recent or favourite tables, no
// database grouping (there is only one database), every table in one list with its filter.
$cfg['ActionLinksMode'] = 'icons';
$cfg['TabsMode'] = 'text';
$cfg['RowActionType'] = 'icons';
$cfg['PropertiesIconic'] = true;
$cfg['MaxNavigationItems'] = 500;
$cfg['NavigationTreeDisplayItemFilterMinimum'] = 1;
$cfg['NavigationTreeDefaultTabTable'] = 'browse';
$cfg['NavigationWidth'] = 248;
$cfg['RepeatCells'] = 0;
// The query stays above its result.
$cfg['RetainQueryBox'] = true;
// Its own settings tables are never installed in a customer's database: no warning about them.
$cfg['PmaNoRelation_DisableWarning'] = true;
$cfg['NumRecentTables'] = 0;
$cfg['NumFavoriteTables'] = 0;
$cfg['NavigationTreeEnableGrouping'] = false;
$cfg['NavigationDisplayServers'] = false;
$cfg['ShowHint'] = false;
$cfg['CheckConfigurationPermissions'] = false;
$cfg['blowfish_secret'] = substr(hash('sha256', (string) getenv('NAVIRACK_DBADMIN_KEY'), true), 0, 32);
// Links are relative to the panel's address of this session (/dbtools/<session>/).
$base = (string) ($_SERVER['HTTP_X_NAVIRACK_BASE'] ?? '');
if (preg_match('~^https?://[^\s"\'<>]+/$~', $base)) $cfg['PmaAbsoluteUri'] = $base;
