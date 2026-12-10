# Stock DokuWiki from the official tarball plus the move and nspages plugins.
# Build context: the fixtures directory (KUDO_FIXTURES).
FROM php:8.3-apache
# Apache runs as www-data; give it the uid of the user running the tests so both
# containers and the host can write the shared data directory.
ARG UID=33
ARG GID=33
RUN groupmod -o -g $GID www-data && usermod -o -u $UID -g $GID www-data
RUN a2enmod rewrite && sed -i 's/AllowOverride None/AllowOverride All/' /etc/apache2/apache2.conf
COPY dw-dl/dokuwiki-stable.tgz /tmp/dw.tgz
RUN tar -C /var/www/html --strip-components=1 -xzf /tmp/dw.tgz && rm /tmp/dw.tgz \
    && sed -E "23,32s/^#//" /var/www/html/.htaccess.dist > /var/www/html/.htaccess && rm /var/www/html/install.php
COPY plugins/lib/plugins/move /var/www/html/lib/plugins/move
COPY plugins/lib/plugins/nspages /var/www/html/lib/plugins/nspages
RUN chmod -R a+rX /var/www/html
