package main

import (
	"log"
	"strconv"
	"strings"
	"time"
)

// replaceHook goes with a replacement on a whole database. WP-CLI saves each row by itself, and the database then waits
// for the disk each time: here the rows are saved 2000 at a time, and the count of what was replaced is said as it goes.
// A connection that was lost takes with it rows WP-CLI believes saved: the command then fails, and says so.
const replaceHook = `WP_CLI::add_hook( 'after_wp_load', function () {
	global $wpdb;
	$new = addslashes( %NEW% );
	$grouped = isset( $wpdb->dbh ) && $wpdb->dbh instanceof mysqli && mysqli_autocommit( $wpdb->dbh, false );
	$link = $grouped ? mysqli_thread_id( $wpdb->dbh ) : 0;
	$rows = 0;
	$done = 0;
	$said = microtime( true );
	$save = function () use ( $wpdb, $grouped, $link ) {
		if ( $grouped && ( mysqli_thread_id( $wpdb->dbh ) !== $link || ! mysqli_commit( $wpdb->dbh ) ) ) {
			WP_CLI::error( 'the connection to the database was lost' );
		}
	};
	add_filter( 'query', function ( $sql ) use ( &$rows, &$done, &$said, $new, $save ) {
		if ( 0 === strncmp( $sql, 'UPDATE', 6 ) ) {
			if ( 0 === ++$rows % 2000 ) {
				$save();
			}
			$done += substr_count( $sql, $new );
			if ( microtime( true ) - $said >= 1 ) {
				$said = microtime( true );
				WP_CLI::line( 'done ' . $done );
			}
		}
		return $sql;
	} );
	WP_CLI::add_hook( 'after_invoke:search-replace', $save );
} );`

// searchReplace replaces a text in every table of the site, serialized values included, and says how far it is.
func (a *Agent) searchReplace(slug string, limit time.Duration, from, to string, done func(int)) (int, error) {
	n, told := 0, false
	out := &lineFeed{line: func(l string) {
		l = strings.TrimSpace(l)
		// The count has a line of its own: a wp-config.php can print other things around it.
		if v, ok := strings.CutPrefix(l, "done "); ok {
			if d, err := strconv.Atoi(v); err == nil {
				done(d)
			}
		} else if v, err := strconv.Atoi(l); err == nil {
			n, told = v, true
		}
	}}
	err := a.wpFollowed(slug, limit, out, "search-replace", from, to, "--all-tables", "--precise", "--skip-plugins", "--skip-themes",
		"--format=count", "--exec="+strings.Replace(replaceHook, "%NEW%", phpString(to), 1))
	if err != nil {
		return 0, err
	}
	if out.flush(); !told { // it succeeded: only the figure is missing
		log.Printf("wp search-replace on %s: count not understood", slug)
	}
	return n, nil
}
