<?php
/**
 * GSM provisioning module for WHMCS (server module "gsm").
 *
 * Sells GSM shared hosting from WHMCS: each WHMCS service is one GSM client account, addressed on the GSM side
 * by external_ref = WHMCS service id (tblhosting.id). Every GSM call is idempotent, so WHMCS can retry.
 *
 * Server settings in WHMCS:
 *   - Hostname: the GSM panel URL (https://panel.example.com) or its host name (then "secure" selects https);
 *   - Password: a GSM API token (gsm_…), not read-only, owned by a staff member or by a reseller owner.
 *     The token is sent only in the Authorization header and is masked in the module log (replaceVars).
 *
 * Checked against the official WHMCS developer documentation on 2026-11-29:
 *   https://developers.whmcs.com/provisioning-modules/
 *   https://developers.whmcs.com/provisioning-modules/getting-started/       (module directory and name)
 *   https://developers.whmcs.com/provisioning-modules/supported-functions/   (function names)
 *   https://developers.whmcs.com/provisioning-modules/core-module-functions/ ("success" or an error message)
 *   https://developers.whmcs.com/provisioning-modules/module-parameters/     ($params keys)
 *   https://developers.whmcs.com/provisioning-modules/meta-data-params/      (MetaData keys)
 *   https://developers.whmcs.com/provisioning-modules/config-options/        (ConfigOptions types and keys)
 *   https://developers.whmcs.com/provisioning-modules/single-sign-on/        (ServiceSingleSignOn return array, dosinglesignon link)
 *   https://developers.whmcs.com/provisioning-modules/usage-update/          (UsageUpdate, tblhosting columns)
 *   https://developers.whmcs.com/provisioning-modules/module-logging/        (logModuleCall signature)
 *   https://developers.whmcs.com/provisioning-modules/client-area-output/    (ClientArea)
 *   https://github.com/WHMCS/sample-provisioning-module                     (TestConnection return keys success/error)
 * Items marked [à vérifier] could not be confirmed in those pages and must be checked on a real WHMCS.
 *
 * Requirements: PHP with the curl and json extensions. No other dependency.
 */

if (!defined('WHMCS')) {
    die('This file cannot be accessed directly');
}

use WHMCS\Database\Capsule;

const GSM_MODULE = 'gsm';
const GSM_TIMEOUT = 30;

function gsm_MetaData()
{
    return array(
        'DisplayName' => 'GSM (hébergement mutualisé)',
        'APIVersion' => '1.1',
        'RequiresServer' => true,
        'DefaultSSLPort' => '443',
        'DefaultNonSSLPort' => '80',
        'ServiceSingleSignOnLabel' => 'Ouvrir le panneau',
        // No AdminSingleSignOn: GSM never issues sign-on links for staff accounts.
    );
}

/**
 * Product settings, available as configoption1 and configoption2 in every call.
 */
function gsm_ConfigOptions()
{
    return array(
        'Forfait GSM' => array(
            'Type' => 'text',
            'Size' => '30',
            'Default' => '',
            'Description' => 'Nom exact ou numéro du forfait GSM (voir le test de connexion du serveur)',
        ),
        'Technologie du premier site' => array(
            'Type' => 'dropdown',
            'Options' => array(
                'none' => 'Aucun site (le client le crée)',
                'php' => 'PHP',
                'static' => 'Statique',
                'node' => 'Node.js',
                'python' => 'Python',
                'go' => 'Go',
                'java' => 'Java',
            ),
            'Default' => 'php',
            'Description' => 'Site créé avec le compte, sur le domaine de la commande',
        ),
        'Conservation après résiliation (jours)' => array(
            'Type' => 'text',
            'Size' => '5',
            'Default' => '30',
            'Description' => 'Données gardées avant suppression définitive par l\'équipe GSM (1 à 365)',
        ),
    );
}

// ---------------------------------------------------------------- HTTP helpers

/** Base URL of the panel from the server settings. */
function gsm_baseUrl(array $params)
{
    $host = trim((string) $params['serverhostname']);
    if ($host === '') {
        $host = trim((string) $params['serverip']);
    }
    if (preg_match('#^https?://#i', $host)) {
        return rtrim($host, '/');
    }
    // Without a scheme in the hostname, the server's "secure" setting chooses https.
    $secure = isset($params['serversecure']) && in_array($params['serversecure'], array(true, 1, '1', 'on', 'yes', 'true'), true);
    $port = isset($params['serverport']) ? trim((string) $params['serverport']) : '';
    $default = $secure ? '443' : '80';
    return ($secure ? 'https://' : 'http://') . $host . ($port !== '' && $port !== $default ? ':' . $port : '');
}

/**
 * Calls the GSM API. Returns the decoded JSON body; throws an Exception carrying GSM's error message.
 * Every call is written to the module log with the token masked.
 */
function gsm_call(array $params, $method, $path, $body = null)
{
    $token = (string) $params['serverpassword'];
    if ($token === '') {
        throw new Exception('Jeton d\'API GSM manquant (champ mot de passe du serveur)');
    }
    $url = gsm_baseUrl($params) . $path;
    $ch = curl_init($url);
    $headers = array('Authorization: Bearer ' . $token, 'Accept: application/json');
    curl_setopt($ch, CURLOPT_CUSTOMREQUEST, $method);
    curl_setopt($ch, CURLOPT_RETURNTRANSFER, true);
    curl_setopt($ch, CURLOPT_CONNECTTIMEOUT, 10);
    curl_setopt($ch, CURLOPT_TIMEOUT, GSM_TIMEOUT);
    curl_setopt($ch, CURLOPT_SSL_VERIFYPEER, true);
    curl_setopt($ch, CURLOPT_SSL_VERIFYHOST, 2);
    curl_setopt($ch, CURLOPT_FOLLOWLOCATION, false);
    if ($body !== null) {
        $json = json_encode($body);
        $headers[] = 'Content-Type: application/json';
        curl_setopt($ch, CURLOPT_POSTFIELDS, $json);
    }
    curl_setopt($ch, CURLOPT_HTTPHEADER, $headers);
    $raw = curl_exec($ch);
    $errno = curl_errno($ch);
    $error = curl_error($ch);
    $status = (int) curl_getinfo($ch, CURLINFO_HTTP_CODE);
    curl_close($ch);

    $decoded = is_string($raw) ? json_decode($raw, true) : null;
    // The request logged is the method, URL and body only: the Authorization header is never part of it.
    logModuleCall(GSM_MODULE, $method . ' ' . $path, array('url' => $url, 'body' => $body), $raw, $decoded, array($token));

    if ($errno) {
        throw new Exception('Panneau GSM injoignable : ' . $error);
    }
    if ($status < 200 || $status >= 300) {
        $msg = is_array($decoded) && isset($decoded['error']) ? $decoded['error'] : ('HTTP ' . $status);
        if (is_array($decoded) && isset($decoded['details']) && is_array($decoded['details'])) {
            $parts = array();
            foreach ($decoded['details'] as $d) {
                if (is_array($d) && isset($d['path'], $d['message'])) {
                    $parts[] = $d['path'] . ' : ' . $d['message'];
                }
            }
            if ($parts) {
                $msg .= ' (' . implode(' ; ', $parts) . ')';
            }
        }
        throw new Exception('GSM : ' . $msg, $status);
    }
    return is_array($decoded) ? $decoded : array();
}

/** The GSM account path of this WHMCS service. */
function gsm_accountPath(array $params, $suffix = '')
{
    return '/api/provisioning/accounts/' . rawurlencode((string) $params['serviceid']) . $suffix;
}

/** Plan reference from the product setting: a number is a plan id, anything else a plan name. */
function gsm_planRef($value)
{
    $value = trim((string) $value);
    if ($value === '') {
        throw new Exception('Forfait GSM non renseigné dans les réglages du produit');
    }
    return ctype_digit($value) ? array('plan_id' => (int) $value) : array('plan' => $value);
}

/** Cuts a string to a length without the mbstring extension (never splits a UTF-8 character). */
function gsm_cut($s, $max)
{
    $s = (string) $s;
    if (preg_match('/^.{0,' . (int) $max . '}/us', $s, $m)) {
        return $m[0];
    }
    return substr($s, 0, $max);
}

function gsm_fail(Exception $e)
{
    return $e->getMessage();
}

// ---------------------------------------------------------------- core functions

function gsm_CreateAccount(array $params)
{
    try {
        $c = isset($params['clientsdetails']) && is_array($params['clientsdetails']) ? $params['clientsdetails'] : array();
        $first = isset($c['firstname']) ? $c['firstname'] : '';
        $last = isset($c['lastname']) ? $c['lastname'] : '';
        $fullName = trim($first . ' ' . $last);
        $company = isset($c['companyname']) ? trim($c['companyname']) : '';
        $domain = strtolower(trim((string) $params['domain']));
        $label = $company !== '' ? $company : ($fullName !== '' ? $fullName : $domain);
        // Several services of one WHMCS client are several GSM accounts: the domain keeps their names apart.
        $name = $domain !== '' ? $label . ' – ' . $domain : $label . ' #' . $params['serviceid'];
        $body = array_merge(array(
            'external_ref' => (string) $params['serviceid'],
            'name' => gsm_cut($name, 80),
            'owner' => array('name' => $fullName !== '' ? $fullName : $label, 'email' => isset($c['email']) ? $c['email'] : ''),
        ), gsm_planRef($params['configoption1']));
        $pack = isset($params['configoption2']) ? trim((string) $params['configoption2']) : '';
        if ($pack !== '' && $pack !== 'none') {
            $site = array('runtime_pack' => $pack);
            if ($domain !== '') {
                $site['domain'] = $domain;
            }
            $body['site'] = $site;
        }
        $r = gsm_call($params, 'POST', '/api/provisioning/accounts', $body);
        if (!empty($r['site_error'])) {
            // The account exists; running "Create" again only retries the site.
            return 'Compte GSM créé, mais pas le site : ' . $r['site_error'];
        }
        return 'success';
    } catch (Exception $e) {
        return gsm_fail($e);
    }
}

function gsm_SuspendAccount(array $params)
{
    try {
        $reason = isset($params['suspendreason']) && trim((string) $params['suspendreason']) !== '' ? (string) $params['suspendreason'] : 'Suspendu par la facturation'; // suspendreason [à vérifier]
        gsm_call($params, 'POST', gsm_accountPath($params, '/suspend'), array('reason' => gsm_cut($reason, 300)));
        return 'success';
    } catch (Exception $e) {
        return gsm_fail($e);
    }
}

function gsm_UnsuspendAccount(array $params)
{
    try {
        gsm_call($params, 'POST', gsm_accountPath($params, '/unsuspend'), array('reason' => 'Réactivé par la facturation'));
        return 'success';
    } catch (Exception $e) {
        return gsm_fail($e);
    }
}

function gsm_TerminateAccount(array $params)
{
    try {
        $days = isset($params['configoption3']) ? (int) $params['configoption3'] : 30;
        if ($days < 1 || $days > 365) {
            $days = 30;
        }
        try {
            gsm_call($params, 'POST', gsm_accountPath($params, '/terminate'), array('reason' => 'Résilié par la facturation', 'keep_days' => $days));
        } catch (Exception $e) {
            // Never created on GSM (e.g. creation failed): nothing to terminate.
            if ($e->getCode() !== 404) {
                throw $e;
            }
        }
        return 'success';
    } catch (Exception $e) {
        return gsm_fail($e);
    }
}

/** Upgrade or downgrade: $params carry the new product's settings. GSM refuses a plan below current usage. */
function gsm_ChangePackage(array $params)
{
    try {
        gsm_call($params, 'POST', gsm_accountPath($params, '/plan'), gsm_planRef($params['configoption1']));
        return 'success';
    } catch (Exception $e) {
        return gsm_fail($e);
    }
}

/** Server settings check: the token is valid and allowed to provision; lists the plans it may sell. */
function gsm_TestConnection(array $params)
{
    try {
        $r = gsm_call($params, 'GET', '/api/provisioning/plans');
        if (!isset($r['plans'])) {
            throw new Exception('Réponse inattendue du panneau GSM');
        }
        return array('success' => true, 'error' => '');
    } catch (Exception $e) {
        $msg = $e->getMessage();
        if ($e->getCode() === 403) {
            $msg .= ' — le jeton doit appartenir à l\'équipe GSM ou au propriétaire d\'un revendeur, et ne pas être en lecture seule pour provisionner';
        }
        return array('success' => false, 'error' => $msg);
    }
}

/** One-time sign-on link (valid 60 s, single use) for the account owner. */
function gsm_ServiceSingleSignOn(array $params)
{
    try {
        $r = gsm_call($params, 'POST', gsm_accountPath($params, '/sso'), array());
        if (empty($r['url'])) {
            throw new Exception('Le panneau GSM n\'a pas renvoyé de lien');
        }
        return array('success' => true, 'redirectTo' => $r['url']);
    } catch (Exception $e) {
        return array('success' => false, 'errorMsg' => $e->getMessage());
    }
}

/**
 * Daily, once per server: disk usage and limits of every GSM account of this token's scope.
 * Bandwidth is not metered by GSM yet: the bandwidth columns are left untouched.
 */
function gsm_UsageUpdate(array $params)
{
    try {
        $rows = gsm_call($params, 'GET', '/api/provisioning/usage');
    } catch (Exception $e) {
        return gsm_fail($e);
    }
    foreach ($rows as $u) {
        if (!is_array($u) || !isset($u['external_ref']) || !ctype_digit((string) $u['external_ref'])) {
            continue;
        }
        $update = array(
            'diskusage' => (int) $u['disk_mb'],
            'disklimit' => (int) $u['disk_limit_mb'],
            'lastupdate' => Capsule::raw('now()'),
        );
        if (isset($u['bandwidth_mb']) && $u['bandwidth_mb'] !== null) {
            $update['bwusage'] = (int) $u['bandwidth_mb'];
        }
        if (isset($u['bandwidth_limit_mb']) && $u['bandwidth_limit_mb'] !== null) {
            $update['bwlimit'] = (int) $u['bandwidth_limit_mb'];
        }
        try {
            // external_ref is the WHMCS service id; the server filter keeps another server's services out.
            Capsule::table('tblhosting')
                ->where('id', (int) $u['external_ref'])
                ->where('server', (int) $params['serverid'])
                ->update($update);
        } catch (Exception $e) {
            logModuleCall(GSM_MODULE, 'UsageUpdate', $u, $e->getMessage(), null, array((string) $params['serverpassword']));
        }
    }
    return 'success';
}

/** Product details page: a button opening the panel through single sign-on. */
function gsm_ClientArea(array $params)
{
    // Link format from the single sign-on documentation.
    $link = 'clientarea.php?action=productdetails&id=' . (int) $params['serviceid'] . '&dosinglesignon=1';
    return '<div class="gsm-panel" style="margin:15px 0">'
        . '<a class="btn btn-primary" href="' . htmlspecialchars($link, ENT_QUOTES, 'UTF-8') . '" target="_blank" rel="noopener">Ouvrir le panneau</a>'
        . '</div>';
}
